/**
 * The merged-pull-request cohort the conflict rates count: one listing of
 * the window, newest update first, stopped at the first pull request updated
 * before what it needs, bounded in count, and kept by pull request and merge
 * commit so the next listing reaches back only to the one before it.
 */
import { describe, expect, it } from "bun:test";
import { failed, ok, type Outcome } from "../../../../plugin/shared/outcome.ts";
import { isoFromMs, parseMs } from "../../../../plugin/shared/time.ts";
import {
  type AskCohortPage,
  COHORT_LIMIT,
  type CohortCache,
  parseCohortCache,
  readCohort,
  RELIST_MARGIN_MS,
} from "../../../../packages/harness/src/skills/resolve-conflicts/lib/cohort.ts";

const DAY = 86_400_000;
const NOW = parseMs("2026-11-18T12:00:00Z");
const SINCE = NOW - 30 * DAY;
const at = (ms: number) => isoFromMs(ms);

interface NodeOptions {
  merged: number;
  updated?: number;
  mergeCommit?: string;
  files?: string[];
  filesCut?: boolean;
  forcePushed?: boolean;
}

function node(n: number, o: NodeOptions): Record<string, unknown> {
  return {
    number: n,
    createdAt: at(o.merged - DAY),
    updatedAt: at(o.updated ?? o.merged),
    mergedAt: at(o.merged),
    headRefOid: String(n).padStart(40, "a"),
    baseRefName: "main",
    mergeCommit: { oid: o.mergeCommit ?? String(n).padStart(40, "c") },
    files: {
      pageInfo: { hasNextPage: o.filesCut === true },
      nodes: (o.files ?? [`src/${n}.ts`]).map((path) => ({ path })),
    },
    commits: {
      totalCount: 1,
      nodes: [
        {
          commit: {
            message: `change ${n}`,
            authoredDate: at(o.merged - DAY),
            committedDate: at(o.merged - DAY),
          },
        },
      ],
    },
    timelineItems: {
      nodes: o.forcePushed ? [{ __typename: "HeadRefForcePushedEvent" }] : [],
    },
  };
}

/** A forge that answers the listing from `nodes`, `size` at a time, and records each page asked. */
function forge(
  nodes: Record<string, unknown>[],
  options: {
    fail?: (
      page: number,
      size: number,
    ) => Outcome<never, "unreadable" | "too-costly"> | null;
    repository?: string;
  } = {},
): { ask: AskCohortPage; asked: { after: string | null; size: number }[] } {
  const asked: { after: string | null; size: number }[] = [];
  const ask: AskCohortPage = async (after, size) => {
    asked.push({ after, size });
    const failure = options.fail?.(asked.length, size) ?? null;
    if (failure !== null) return failure;
    const start = after === null ? 0 : Number(after);
    const page = nodes.slice(start, start + size);
    const end = start + page.length;
    return ok({
      data: {
        rateLimit: { cost: 1, remaining: 4999 },
        repository: {
          nameWithOwner: options.repository ?? "acme/widgets",
          defaultBranchRef: { name: "main" },
          pullRequests: {
            pageInfo: {
              hasNextPage: end < nodes.length,
              endCursor: String(end),
            },
            nodes: page,
          },
        },
      },
    });
  };
  return { ask, asked };
}

describe("the merged-pull-request cohort", () => {
  it("lists the window, stops at the first pull request updated before it, and keeps only merges inside it", async () => {
    const nodes = [
      node(3, { merged: NOW - 1 * DAY }),
      node(2, { merged: NOW - 2 * DAY, files: ["a.ts", "b.ts"] }),
      // Merged before the window, updated inside it: listed, not counted.
      node(9, { merged: SINCE - 5 * DAY, updated: NOW - 3 * DAY }),
      node(1, { merged: NOW - 10 * DAY }),
      node(0, { merged: SINCE - 2 * DAY }),
      node(-1, { merged: SINCE - 3 * DAY }),
    ];
    const { ask, asked } = forge(nodes);
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
      pageSize: 2,
    });
    if (!read.ok) throw new Error(read.failure.reason);
    const cohort = read.value;
    expect(cohort.repository).toBe("acme/widgets");
    expect(cohort.defaultBranch).toBe("main");
    expect(cohort.prs.map((p) => p.number)).toEqual([1, 2, 3]);
    expect(cohort.prs[1]?.files).toEqual(["a.ts", "b.ts"]);
    // The third page holds the first pull request updated before the window: no fourth is asked.
    expect(asked.map((a) => a.after)).toEqual([null, "2", "4"]);
    expect(cohort.listing).toMatchObject({
      pages: 3,
      listed: 4,
      reused: 0,
      cost: 3,
      from: "window",
    });
    expect(cohort.cache.listedAt).toBe(at(NOW));
    expect(cohort.cache.since).toBe(at(SINCE));
  });

  it("reads a pull request's force-push and a file list cut at its page", async () => {
    const { ask } = forge([
      node(4, { merged: NOW - DAY, forcePushed: true, filesCut: true }),
    ]);
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
    });
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.prs[0]).toMatchObject({
      number: 4,
      forcePushed: true,
      filesCut: true,
      commitCount: 1,
      commits: [{ message: "change 4" }],
    });
  });

  it("keeps the reduced page size for the rest of the listing", async () => {
    const nodes = [1, 2, 3, 4, 5, 6].map((n) =>
      node(n, { merged: NOW - n * DAY }),
    );
    const { ask, asked } = forge(nodes, {
      fail: (_, size) => (size > 2 ? failed("too-costly", "HTTP 502") : null),
    });
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
      pageSize: 4,
    });
    if (!read.ok) throw new Error(read.failure.reason);
    expect(asked.map((a) => a.size)).toEqual([4, 2, 2, 2]);
  });

  it("does not read a listing or a file list that does not say whether it has more", async () => {
    const answer = (mutate: (n: Record<string, unknown>) => void) => {
      const n = node(1, { merged: NOW - DAY });
      mutate(n);
      return n;
    };
    const noListingFlag: AskCohortPage = async () =>
      ok({
        data: {
          repository: {
            nameWithOwner: "acme/widgets",
            pullRequests: { pageInfo: {}, nodes: [node(1, { merged: NOW })] },
          },
        },
      });
    const listing = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask: noListingFlag,
    });
    expect(listing.ok).toBe(false);
    const { ask } = forge([
      answer((n) => {
        (n.files as Record<string, unknown>).pageInfo = {};
      }),
    ]);
    const files = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
    });
    expect(files.ok).toBe(false);
  });

  it("is cut when the listing reaches its bound before the window ends, and says so", async () => {
    const nodes = Array.from({ length: 6 }, (_, i) =>
      node(100 - i, { merged: NOW - (i + 1) * 3_600_000 }),
    );
    const { ask } = forge(nodes);
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
      pageSize: 2,
      limit: 4,
    });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure.code).toBe("cut");
    expect(read.failure.reason).toContain("4");
    expect(read.failure.cache?.cursor).toEqual({
      after: "4",
      listed: 4,
      pages: 3,
      cost: 3,
    });
  });

  it("is not cut when the listing ends exactly at its bound, even with a next page", async () => {
    const nodes = [
      ...Array.from({ length: 4 }, (_, i) =>
        node(4 - i, { merged: NOW - (i + 1) * DAY }),
      ),
      node(9, { merged: SINCE - 2 * DAY }),
      node(8, { merged: SINCE - 3 * DAY }),
    ];
    const { ask, asked } = forge(nodes);
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
      pageSize: 2,
      limit: 4,
    });
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.prs.map((p) => p.number)).toEqual([1, 2, 3, 4]);
    expect(read.value.listing).toMatchObject({ pages: 3, listed: 4 });
    expect(asked.map((a) => a.size)).toEqual([2, 2, 1]);
  });

  it("continues a cut listing from where it stopped on the next run", async () => {
    const nodes = Array.from({ length: 6 }, (_, i) =>
      node(6 - i, { merged: NOW - (i + 1) * DAY }),
    );
    const first = forge(nodes);
    const cut = await readCohort({
      since: SINCE,
      until: null,
      now: NOW - DAY,
      cache: null,
      ask: first.ask,
      pageSize: 2,
      limit: 4,
    });
    expect(cut.ok).toBe(false);
    if (cut.ok) return;
    expect(cut.failure.code).toBe("cut");
    const cache = cut.failure.cache;
    expect(cache?.cursor).toEqual({
      after: "4",
      listed: 4,
      pages: 3,
      cost: 3,
    });
    const second = forge(nodes);
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: JSON.parse(JSON.stringify(cache)) as unknown,
      ask: second.ask,
      pageSize: 2,
      limit: 4,
    });
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.prs.map((p) => p.number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(second.asked).toEqual([
      { after: "4", size: 2 },
      { after: null, size: 2 },
    ]);
    expect(read.value.listing).toMatchObject({
      pages: 5,
      listed: 7,
      reused: 3,
      cost: 5,
      from: "window",
    });
    expect(read.value.cache.cursor).toBeNull();
    expect(read.value.cache.listedAt).toBe(at(NOW));
  });

  it("refreshes entries that moved ahead of a saved cursor before completing", async () => {
    const options = { since: SINCE, until: null, pageSize: 2, limit: 6 };
    const listedAt = NOW - DAY + 500;
    const original = Array.from({ length: 7 }, (_, i) =>
      node(i + 1, { merged: listedAt - (i + 1) * DAY }),
    );
    const cut = await readCohort({
      ...options,
      now: listedAt,
      cache: null,
      ask: forge(original).ask,
    });
    if (cut.ok) throw new Error("expected a cut listing");
    const fresh = [
      node(8, { merged: NOW }),
      node(1, { merged: listedAt - DAY, updated: NOW - 1, files: ["new.ts"] }),
      // The update crossed the cursor in the second the scan started.
      node(7, { merged: listedAt - 7 * DAY, updated: listedAt - 500 }),
      ...original.slice(1, 6),
    ];
    const read = await readCohort({
      ...options,
      now: NOW,
      cache: cut.failure.cache,
      ask: forge(fresh).ask,
    });
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.prs.map((pr) => pr.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(read.value.prs[0]?.files).toEqual(["new.ts"]);
    expect(read.value.cache.cursor).toBeNull();
  });

  it("checkpoints a cut refresh and checks changes during that refresh before completing", async () => {
    const options = { since: SINCE, until: null, pageSize: 1, limit: 3 };
    const listedAt = NOW - 2 * DAY;
    const original = Array.from({ length: 4 }, (_, i) =>
      node(i + 1, { merged: listedAt - (i + 1) * DAY }),
    );
    const first = await readCohort({
      ...options,
      now: listedAt,
      cache: null,
      ask: forge(original).ask,
    });
    if (first.ok) throw new Error("expected a cut listing");
    const fresh = [
      node(7, { merged: listedAt + DAY - 1 }),
      node(6, { merged: listedAt + DAY - 2 }),
      node(5, { merged: listedAt + DAY - 3 }),
      ...original,
    ];
    const tail = await readCohort({
      ...options,
      now: listedAt + DAY,
      cache: first.failure.cache,
      ask: forge(fresh).ask,
    });
    if (tail.ok) throw new Error("expected the tail to be cut again");
    expect(tail.failure.cache?.cursor?.after).toBe("6");

    const refreshAt = listedAt + DAY + 1000;
    const pending = await readCohort({
      ...options,
      limit: 1,
      now: refreshAt,
      cache: tail.failure.cache,
      ask: forge(fresh).ask,
    });
    if (pending.ok) throw new Error("expected a refresh to be pending");
    expect(pending.failure.cache?.cursor).toMatchObject({
      after: null,
      refreshFrom: at(listedAt),
    });

    const cut = await readCohort({
      ...options,
      limit: 2,
      now: refreshAt,
      cache: JSON.parse(JSON.stringify(pending.failure.cache)) as unknown,
      ask: forge(fresh).ask,
    });
    if (cut.ok) throw new Error("expected a cut refresh");
    expect(cut.failure.cache?.cursor?.after).toBe("2");

    const latest = [node(8, { merged: NOW }), ...fresh];
    const done = await readCohort({
      ...options,
      limit: 5,
      now: NOW,
      cache: cut.failure.cache,
      ask: forge(latest).ask,
    });
    if (!done.ok) throw new Error(done.failure.reason);
    expect(done.value.prs.map((pr) => pr.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(done.value.cache.cursor).toBeNull();
  });

  it("bounds the listing at the forge's own count by default", () => {
    expect(COHORT_LIMIT).toBe(1000);
  });

  it("keeps the forge's own error text when a page answers with errors", async () => {
    const ask: AskCohortPage = async () =>
      ok({
        errors: [
          { message: "Could not resolve to a Repository with the name." },
        ],
        data: { repository: null },
      });
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
    });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure.code).toBe("unreadable");
    expect(read.failure.reason).toContain(
      "Could not resolve to a Repository with the name.",
    );
  });

  it("does not read when a page does not", async () => {
    const { ask } = forge(
      [node(1, { merged: NOW - DAY }), node(2, { merged: NOW - DAY })],
      {
        fail: (page) =>
          page === 2
            ? failed("unreadable", "gh api graphql exited 1: HTTP 401")
            : null,
      },
    );
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
      pageSize: 1,
    });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure.code).toBe("unreadable");
    expect(read.failure.reason).toContain("HTTP 401");
  });

  it("does not read when a pull request of a page does not", async () => {
    const broken = { ...node(1, { merged: NOW - DAY }), mergedAt: 7 };
    const { ask } = forge([broken]);
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
    });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.failure.code).toBe("unreadable");
  });

  it("asks a page the forge ran out of time on again at half the size", async () => {
    const nodes = [1, 2, 3, 4].map((n) => node(n, { merged: NOW - n * DAY }));
    const { ask, asked } = forge(nodes, {
      fail: (_, size) => (size > 2 ? failed("too-costly", "HTTP 502") : null),
    });
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache: null,
      ask,
      pageSize: 4,
    });
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.prs).toHaveLength(4);
    expect(asked[0]?.size).toBe(4);
    expect(asked[1]?.size).toBe(2);
  });

  it("reuses the previous listing: it reaches back only to that listing, and keeps what it held by pull request and merge commit", async () => {
    const listedAt = NOW - DAY;
    const first = forge([
      node(2, { merged: NOW - 2 * DAY }),
      node(1, { merged: NOW - 20 * DAY, mergeCommit: "1".repeat(40) }),
    ]);
    const earlier = await readCohort({
      since: SINCE - DAY,
      until: null,
      now: listedAt,
      cache: null,
      ask: first.ask,
    });
    if (!earlier.ok) throw new Error(earlier.failure.reason);
    const cache = JSON.parse(JSON.stringify(earlier.value.cache)) as unknown;

    const nodes = [
      node(5, { merged: NOW - 3_600_000 }),
      // Merged inside the window, updated since the previous listing: its new merge commit replaces the kept one.
      node(1, {
        merged: NOW - 20 * DAY,
        updated: NOW - 2 * 3_600_000,
        mergeCommit: "f".repeat(40),
      }),
      // Updated before the previous listing, less its margin: the listing stops here.
      node(2, {
        merged: NOW - 2 * DAY,
        updated: listedAt - RELIST_MARGIN_MS - 1,
      }),
      node(7, { merged: NOW - 25 * DAY }),
    ];
    const second = forge(nodes);
    const read = await readCohort({
      since: SINCE,
      until: null,
      now: NOW,
      cache,
      ask: second.ask,
      pageSize: 3,
    });
    if (!read.ok) throw new Error(read.failure.reason);
    expect(second.asked).toHaveLength(1);
    expect(read.value.prs.map((p) => [p.number, p.mergeCommit])).toEqual([
      [1, "f".repeat(40)],
      [2, String(2).padStart(40, "c")],
      [5, String(5).padStart(40, "c")],
    ]);
    expect(read.value.listing).toMatchObject({
      from: "previous listing",
      reused: 1,
    });
  });

  it("does not reuse a listing of another repository or of a shorter window", async () => {
    const make = (repository: string, since: number): CohortCache => ({
      schema: "merged-pr-cohort/v1",
      repository,
      since: at(since),
      listedAt: at(NOW - DAY),
      prs: [],
    });
    const nodes = [
      node(2, { merged: NOW - 2 * DAY, updated: NOW - 3 * DAY }),
      node(1, { merged: NOW - 20 * DAY }),
    ];
    for (const cache of [
      make("acme/other", SINCE),
      make("acme/widgets", SINCE + DAY),
    ]) {
      const { ask } = forge(nodes);
      const read = await readCohort({
        since: SINCE,
        until: null,
        now: NOW,
        cache,
        ask,
      });
      if (!read.ok) throw new Error(read.failure.reason);
      expect(read.value.listing.from).toBe("window");
      expect(read.value.prs.map((p) => p.number)).toEqual([1, 2]);
    }
  });

  it("relists a cached branch whose commit evidence only has a headline", async () => {
    const { ask } = forge([node(1, { merged: NOW - 2 * DAY })]);
    const options = { since: SINCE, until: null, now: NOW - DAY, ask };
    const first = await readCohort({ ...options, cache: null });
    if (!first.ok) throw new Error(first.failure.reason);
    const cache = {
      ...first.value.cache,
      prs: first.value.cache.prs.map((pr) => ({
        ...pr,
        commits: pr.commits.map(({ message, ...dates }) => ({
          ...dates,
          subject: message,
        })),
      })),
    };
    const next = await readCohort({ ...options, now: NOW, cache });
    if (!next.ok) throw new Error(next.failure.reason);
    expect(next.value.listing.from).toBe("window");
    expect(next.value.prs[0]?.commits[0]?.message).toBe("change 1");
  });

  it("refuses a kept listing that does not read", () => {
    expect(parseCohortCache({ schema: "merged-pr-cohort/v1" })).toBeNull();
    expect(parseCohortCache("nonsense")).toBeNull();
  });
});
