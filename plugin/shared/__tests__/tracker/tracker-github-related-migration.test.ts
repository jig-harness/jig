import { describe, expect, it } from "bun:test";
import {
  MIGRATION_WRITE_SPACING_MS,
  migrateRelations,
} from "../../../../packages/harness/src/shared/tracker/github/related-migration.ts";
import { PAGE } from "../../../../packages/harness/src/shared/tracker/github/read.ts";
import { GitHubApiError } from "../../../../packages/harness/src/shared/tracker/github/transport.ts";
import { isoFromMs } from "../../time.ts";
import {
  conn,
  gitHub,
  issueNode,
  oneIssue,
  READ_FAILURES,
  writes,
} from "./github-fixtures.ts";

const ref = (n: number, repo = "acme/app") => ({
  number: n,
  repository: { nameWithOwner: repo },
});

interface Comment {
  id: string;
  body: string;
  authorAssociation: string;
  author?: { login: string; __typename: string };
  viewerDidAuthor?: boolean;
}

type Answer = (variables: Record<string, unknown>) => unknown;

/** A clock whose waits advance it, so pacing tests assert timing without sleeping. */
function virtualClock(start = 0) {
  let now = start;
  return {
    clock: {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    },
    at: () => now,
  };
}

/** An adapter whose repository keeps issues with comments and related links, and applies the writes. */
function repository(
  comments: Record<number, Comment[]>,
  links: Record<number, number[]> = {},
  opts: {
    refuseSupersession?: () => boolean;
    refuse?: Set<string>;
    paginated?: boolean;
    permissionRateLimit?: GitHubApiError;
    refuseRateLimit?: (
      op: "TrackerAddRelatesTo" | "TrackerComment",
      variables: Record<string, unknown>,
    ) => GitHubApiError | null;
    onWrite?: (op: "TrackerAddRelatesTo" | "TrackerComment") => void;
  } = {},
) {
  const numbers = [
    ...new Set([
      ...Object.keys(comments).map(Number),
      ...Object.keys(links).map(Number),
    ]),
  ].sort((a, b) => a - b);
  const linksOf = (n: number, after: unknown = null) => {
    const start = typeof after === "string" ? Number(after) : 0;
    const end = start + PAGE;
    const related = links[n] ?? [];
    return conn(
      related.slice(start, end).map((m) => ({ id: `I_${m}`, ...ref(m) })),
      end < related.length ? String(end) : null,
    );
  };
  const dated = (n: number) =>
    conn(
      (comments[n] ?? []).map((m) => ({
        ...m,
        createdAt: "2026-01-01T00:00:00Z",
      })),
    );
  const nodeOf = (id: unknown) => Number(String(id).slice(2));
  let nextReceipt = 0;
  const answers: Record<string, Answer> = {
    TrackerLegacyRelated: () => ({
      repository: {
        issues: conn(
          numbers.map((n) => ({
            id: `I_${n}`,
            number: n,
            relatesTo: linksOf(n),
            comments: opts.paginated
              ? conn([], "more")
              : conn(comments[n] ?? []),
          })),
        ),
      },
    }),
    TrackerIssue: (v) =>
      oneIssue(
        issueNode({
          number: v.number as number,
          extra: {
            relatesTo: linksOf(v.number as number),
            blockedBy: conn([]),
            blocking: conn([]),
            duplicateOf: null,
            timelineItems: conn([]),
          },
        }),
      ),
    TrackerComments: (v) => ({
      repository: {
        issue: { id: `I_${v.number}`, comments: dated(v.number as number) },
      },
    }),
    TrackerRelatedPages: ({ id, after }) => ({
      node: { relatesTo: linksOf(nodeOf(id), after) },
    }),
    TrackerMigrationComment: ({ id }) => ({
      node:
        Object.values(comments)
          .flat()
          .find((comment) => comment.id === id) ?? null,
    }),
    TrackerCollaborator: ({ login }) => {
      if (login === "unknown") return READ_FAILURES.refusal;
      if (login === "limited" && opts.permissionRateLimit)
        throw opts.permissionRateLimit;
      return collaborator(String(login), login === "reader" ? "READ" : "WRITE");
    },
    TrackerAddRelatesTo: (v) => {
      const limited = opts.refuseRateLimit?.("TrackerAddRelatesTo", v);
      if (limited !== undefined && limited !== null) throw limited;
      if (opts.refuse?.has(String(v.relatedIssueId)))
        throw new Error("refused");
      opts.onWrite?.("TrackerAddRelatesTo");
      const a = nodeOf(v.issueId);
      const b = nodeOf(v.relatedIssueId);
      links[a] = [...(links[a] ?? []), b];
      links[b] = [...(links[b] ?? []), a];
      return {};
    },
    TrackerComment: (v) => {
      const limited = opts.refuseRateLimit?.("TrackerComment", v);
      if (limited !== undefined && limited !== null) throw limited;
      if (opts.refuseSupersession?.()) throw new Error("not allowed");
      opts.onWrite?.("TrackerComment");
      const subject = nodeOf(v.subjectId);
      const issueComments = comments[subject] ?? [];
      comments[subject] = issueComments;
      issueComments.push({
        id: `R_${++nextReceipt}`,
        body: String(v.body),
        authorAssociation: "OWNER",
        viewerDidAuthor: true,
      });
      return {};
    },
  };
  return gitHub((c) => answers[c.op]?.(c.variables) ?? {});
}

const collaborator = (login: string, permission: string) => ({
  repository: {
    collaborators: { edges: [{ permission, node: { login } }] },
  },
});

const legacy = (
  id: string,
  target: number,
  authorAssociation = "OWNER",
  login = "writer",
) => ({
  id,
  body: `<!-- jig:related acme/app#${target} -->\nRelated to acme/app#${target}.`,
  authorAssociation,
  author: { login, __typename: "User" },
});

describe("GitHub adapter: migrating related comments to native links", () => {
  it("converts each legacy comment once and a second run finds nothing", async () => {
    const comments = {
      1: [legacy("C1", 2)],
      2: [legacy("C2", 1)],
      3: [legacy("C3", 1)],
    };
    const links: Record<number, number[]> = {};
    const { t, calls, client } = repository(comments, links);
    const clock = virtualClock();
    const first = await migrateRelations(client, { clock: clock.clock });
    expect(first).toEqual({
      dryRun: false,
      scanned: 3,
      links: [
        { issue: "#1", related: "#2" },
        { issue: "#3", related: "#1" },
      ],
      converted: [
        { issue: "#1", related: "#2", comment: "C1" },
        { issue: "#2", related: "#1", comment: "C2" },
        { issue: "#3", related: "#1", comment: "C3" },
      ],
      unresolved: [],
      unmarked: [],
      skipped: [],
    });
    expect(links).toEqual({ 1: [2, 3], 2: [1], 3: [1] });
    expect(comments[1][0]?.body).toBe(legacy("C1", 2).body);
    expect(comments[1][1]?.body).toBe(
      "<!-- jig:related-superseded C1 acme/app#2 -->",
    );
    const written = writes(calls).length;
    const second = await migrateRelations(client, { clock: clock.clock });
    expect(second).toMatchObject({
      links: [],
      converted: [],
      unmarked: [],
      skipped: [],
    });
    expect(writes(calls).length).toBe(written);
    expect(await t.listRelations("#1")).toEqual([
      { type: "related", issue: "#2" },
      { type: "related", issue: "#3" },
    ]);
    links[1] = [3];
    links[2] = [];
    expect(await t.listRelations("#1")).toEqual([
      { type: "related", issue: "#3" },
    ]);
    expect(
      (await migrateRelations(client, { clock: clock.clock })).links,
    ).toEqual([]);
  });

  it("honors only trusted supersessions and only for the named comment and target", async () => {
    const source = legacy("C1", 2);
    const comments = {
      1: [
        { ...source, body: `${source.body}\n${legacy("C1", 3).body}` },
        {
          ...legacy("C2", 4),
          body: "<!-- jig:related-superseded C1 acme/app#2 -->",
        },
        {
          ...legacy("C3", 4, "MEMBER", "reader"),
          body: "<!-- jig:related-superseded C1 acme/app#3 -->",
        },
        legacy("C4", 2),
      ],
    };
    const { client, t } = repository(comments);
    expect(await t.listRelations("#1")).toEqual([
      { type: "related", issue: "#3" },
      { type: "related", issue: "#2" },
    ]);
    const result = await migrateRelations(client, { dryRun: true });
    expect(result.converted).toEqual([
      { issue: "#1", related: "#3", comment: "C1" },
      { issue: "#1", related: "#2", comment: "C4" },
    ]);
  });

  it("writes nothing on a dry run, and ignores a comment by a stranger", async () => {
    const comments = {
      1: [legacy("C1", 2), legacy("C9", 5, "NONE")],
    };
    const { calls, t } = repository(comments);
    if (!t.migrateRelations) throw new Error("GitHub migration is unavailable");
    const report = await t.migrateRelations({ dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
    ]);
    expect(report.skipped).toEqual([]);
    expect(report.writes).toBe(2);
    expect(report.expectedDurationMs).toBe(MIGRATION_WRITE_SPACING_MS);
    expect(writes(calls)).toEqual([]);
  });

  it.each([false, true])(
    "verifies marker authors' write access (paginated: %s)",
    async (paginated) => {
      const own = { ...legacy("C4", 5, "NONE"), viewerDidAuthor: true };
      const comments = {
        1: [
          legacy("C1", 2, "MEMBER", "reader"),
          legacy("C2", 3, "COLLABORATOR"),
          legacy("C3", 4, "OWNER", "unknown"),
          own,
          legacy("C5", 6, "MEMBER", "WRITER"),
          {
            ...legacy("C6", 7),
            author: { login: "unused", __typename: "User" },
            body: "No marker",
          },
          {
            ...legacy("C7", 8, "MEMBER", "helper"),
            author: { login: "helper", __typename: "Bot" },
            body: `${legacy("x", 8).body}\n${legacy("x", 8).body}\n${legacy("x", 9).body}`,
          },
          {
            id: "C8",
            body: legacy("x", 10).body,
            authorAssociation: "MEMBER",
          },
        ],
      };
      const { calls, client } = repository(comments, {}, { paginated });
      const report = await migrateRelations(client, {
        clock: virtualClock().clock,
      });
      expect(report?.converted.map((c) => c.comment)).toEqual([
        "C2",
        "C4",
        "C5",
      ]);
      expect(report?.skipped).toEqual([
        {
          issue: "#1",
          related: "#2",
          comment: "C1",
          reason: "no-write-access",
        },
        { issue: "#1", related: "#4", comment: "C3", reason: "unverified" },
        { issue: "#1", related: "#8", comment: "C7", reason: "unverified" },
        { issue: "#1", related: "#9", comment: "C7", reason: "unverified" },
        {
          issue: "#1",
          related: "#10",
          comment: "C8",
          reason: "no-write-access",
        },
      ]);
      expect(writes(calls)).toEqual([
        "TrackerAddRelatesTo",
        "TrackerComment",
        "TrackerAddRelatesTo",
        "TrackerComment",
        "TrackerAddRelatesTo",
        "TrackerComment",
      ]);
      const commentRead = paginated
        ? "TrackerComments"
        : "TrackerLegacyRelated";
      expect(calls.find((c) => c.op === commentRead)?.query).toContain(
        "author { __typename login }",
      );
      const lookups = calls.filter((c) => c.op === "TrackerCollaborator");
      expect(lookups.map((c) => c.variables)).toEqual([
        { owner: "acme", name: "app", login: "reader" },
        { owner: "acme", name: "app", login: "writer" },
        { owner: "acme", name: "app", login: "unknown" },
      ]);
    },
  );

  it("posts only the supersession when the link is native and retries a refused post", async () => {
    const comments = { 1: [legacy("C1", 2)] };
    const links: Record<number, number[]> = { 1: [2], 2: [1] };
    let refusing = true;
    const { calls, client } = repository(comments, links, {
      refuseSupersession: () => refusing,
    });
    const stuck = await migrateRelations(client, {
      clock: virtualClock().clock,
    });
    expect(stuck?.links).toEqual([]);
    expect(stuck?.unmarked).toEqual([
      { issue: "#1", related: "#2", comment: "C1", reason: "not allowed" },
    ]);
    expect(writes(calls)).toEqual(["TrackerComment"]);
    refusing = false;
    const resumed = await migrateRelations(client, {
      clock: virtualClock().clock,
    });
    expect(resumed.links).toEqual([]);
    expect(resumed.unmarked).toEqual([]);
    expect(resumed.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
    ]);
  });

  it("reports a comment naming an issue that is gone", async () => {
    const comments = { 1: [legacy("C1", 2)] };
    // Every target issue lookup finds nothing.
    const gone = gitHub((c) => {
      if (c.op === "TrackerLegacyRelated")
        return {
          repository: {
            issues: conn([
              {
                id: "I_1",
                number: 1,
                relatesTo: conn([]),
                comments: conn(comments[1]),
              },
            ]),
          },
        };
      if (c.op === "TrackerCollaborator")
        return collaborator("writer", "WRITE");
      return oneIssue(null);
    });
    const report = await migrateRelations(gone.client, {
      clock: virtualClock().clock,
    });
    expect(report?.unresolved).toEqual([
      {
        issue: "#1",
        related: "#2",
        why: "the issue does not exist or is not visible",
      },
    ]);
    expect(report?.converted).toEqual([]);
    expect(writes(gone.calls)).toEqual([]);
  });

  it("keeps the markers of a comment's other links when one cannot be converted", async () => {
    const comments = {
      1: [
        {
          ...legacy("C1", 2),
          body: `${legacy("x", 2).body}\n${legacy("x", 3).body}`,
        },
      ],
    };
    const links: Record<number, number[]> = {};
    const { client } = repository(comments, links, {
      refuse: new Set(["I_3"]),
    });
    const report = await migrateRelations(client, {
      clock: virtualClock().clock,
    });
    expect(report?.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
    ]);
    expect(report?.unresolved).toEqual([
      { issue: "#1", related: "#3", why: "refused" },
    ]);
    expect(comments[1][1]?.body).toBe(
      "<!-- jig:related-superseded C1 acme/app#2 -->",
    );
    expect(comments[1][0]?.body).toContain("<!-- jig:related acme/app#3 -->");
    // The pair GitHub refused does not stop the issues after it.
    expect(report?.scanned).toBe(1);
  });

  it("dry run counts each mutation once and reports the pacing duration", async () => {
    const body = `${legacy("x", 2).body}\n${legacy("x", 3).body}`;
    const comments = { 1: [{ ...legacy("C1", 2), body }] };
    const { calls, client } = repository(comments);
    const report = await migrateRelations(client, {
      dryRun: true,
      clock: virtualClock().clock,
    });
    expect(report.links).toEqual([
      { issue: "#1", related: "#2" },
      { issue: "#1", related: "#3" },
    ]);
    expect(report.converted).toHaveLength(2);
    expect(report.writes).toBe(3);
    expect(report.expectedDurationMs).toBe(2 * MIGRATION_WRITE_SPACING_MS);
    expect(writes(calls)).toEqual([]);
  });

  it("paces writes under GitHub's content-creation limit for more than 100 writes", async () => {
    const targets = Array.from({ length: 110 }, (_, i) => i + 2);
    const body = targets
      .map((n) => `<!-- jig:related acme/app#${n} -->`)
      .join("\n");
    const comments = { 1: [{ ...legacy("C1", 2), body }] };
    const links: Record<number, number[]> = {};
    const { clock, at } = virtualClock();
    const written: number[] = [];
    const { client } = repository(comments, links, {
      onWrite: () => written.push(at()),
    });
    const report = await migrateRelations(client, { clock });
    expect(report.links).toHaveLength(110);
    expect(report.converted).toHaveLength(110);
    expect(report.unresolved).toEqual([]);
    expect(report.stopped).toBeUndefined();
    expect(written).toHaveLength(111);
    for (let i = 1; i < written.length; i++) {
      const previous = written[i - 1];
      const current = written[i];
      if (previous === undefined || current === undefined) continue;
      expect(current - previous).toBeGreaterThanOrEqual(
        MIGRATION_WRITE_SPACING_MS,
      );
    }
    const windowMs = 60_000;
    const allowed = Math.ceil(windowMs / MIGRATION_WRITE_SPACING_MS);
    let most = 0;
    for (let i = 0; i < written.length; i++) {
      const start = written[i];
      if (start === undefined) continue;
      let count = 0;
      for (let j = i; j < written.length; j++) {
        const time = written[j];
        if (time === undefined || time - start >= windowMs) break;
        count++;
      }
      most = Math.max(most, count);
    }
    expect(most).toBeLessThanOrEqual(allowed);
    expect(at()).toBe(110 * MIGRATION_WRITE_SPACING_MS);
  });

  it("leaves headroom in every rolling hour and estimates the same pacing in dry runs", async () => {
    const { clock, at } = virtualClock();
    const written: number[] = [];
    const body = Array.from(
      { length: 510 },
      (_, i) => `<!-- jig:related acme/app#${i + 2} -->`,
    ).join("\n");
    const { client } = repository(
      { 1: [{ ...legacy("C1", 2), body }] },
      {},
      { onWrite: () => written.push(at()) },
    );

    const preview = await migrateRelations(client, { clock, dryRun: true });
    expect(written).toEqual([]);
    const report = await migrateRelations(client, { clock });
    expect(report.stopped).toBeUndefined();
    expect(written).toHaveLength(511);
    for (let i = 400; i < written.length; i++) {
      expect(
        (written[i] as number) - (written[i - 400] as number),
      ).toBeGreaterThanOrEqual(3_600_000);
    }
    expect(preview.writes).toBe(written.length);
    expect(preview.expectedDurationMs).toBe(at());
  });

  it("preserves an edit made after the last read and before the supersession write", async () => {
    const comment = legacy("C1", 2);
    const latest =
      "New prose\n<!-- jig:related acme/app#2 -->\n<!-- jig:related acme/app#3 -->";
    const { calls, client } = repository(
      { 1: [comment] },
      {},
      {
        onWrite(op) {
          if (op !== "TrackerAddRelatesTo") comment.body = latest;
        },
      },
    );
    const report = await migrateRelations(client, {
      clock: virtualClock().clock,
    });
    expect(comment.body).toBe(latest);
    expect(writes(calls)).toHaveLength(2);
    expect(report.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
    ]);
  });

  it("stops at a secondary-limit refusal and resumes without writing a link twice", async () => {
    const until = 1_800_000_000_000;
    const body = [2, 3, 4]
      .map((n) => `<!-- jig:related acme/app#${n} -->`)
      .join("\n");
    const comments = { 1: [{ ...legacy("C1", 2), body }] };
    const links: Record<number, number[]> = {};
    let refused = false;
    const { calls, client } = repository(comments, links, {
      refuseRateLimit: (op, v) => {
        if (
          !refused &&
          op === "TrackerAddRelatesTo" &&
          String(v.relatedIssueId) === "I_3"
        ) {
          refused = true;
          return new GitHubApiError(
            "GitHub API HTTP 403: You have exceeded a secondary rate limit",
            { code: "rate-limited", retryAfterMs: 60_000, until },
          );
        }
        return null;
      },
    });
    const clock = virtualClock();
    const first = await migrateRelations(client, { clock: clock.clock });
    expect(first).toEqual({
      dryRun: false,
      scanned: 1,
      links: [{ issue: "#1", related: "#2" }],
      converted: [],
      unresolved: [],
      unmarked: [],
      skipped: [],
      stopped: {
        issue: "#1",
        related: ["#3"],
        reason: "GitHub API HTTP 403: You have exceeded a secondary rate limit",
        retryAt: isoFromMs(until),
      },
    });
    expect(
      calls.filter((c) => c.op === "TrackerIssue" && c.variables.number === 4),
    ).toEqual([]);
    expect(writes(calls)).toEqual([
      "TrackerAddRelatesTo",
      "TrackerAddRelatesTo",
    ]);
    const second = await migrateRelations(client, { clock: clock.clock });
    expect(second.stopped).toBeUndefined();
    expect(second.links).toEqual([
      { issue: "#1", related: "#3" },
      { issue: "#1", related: "#4" },
    ]);
    expect(second.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
      { issue: "#1", related: "#3", comment: "C1" },
      { issue: "#1", related: "#4", comment: "C1" },
    ]);
    expect(second.unresolved).toEqual([]);
    expect(links).toEqual({ 1: [2, 3, 4], 2: [1], 3: [1], 4: [1] });
    expect(comments[1][0]?.body).toBe(body);
    expect(comments[1][1]?.body).toBe(
      [
        "<!-- jig:related-superseded C1 acme/app#2 -->",
        "<!-- jig:related-superseded C1 acme/app#3 -->",
        "<!-- jig:related-superseded C1 acme/app#4 -->",
      ].join("\n"),
    );
  });

  it("stops at a secondary-limit refusal on a supersession comment and resumes", async () => {
    const until = 1_800_000_000_000;
    const body = `${legacy("x", 2).body}\n${legacy("x", 3).body}`;
    const comments = { 1: [{ ...legacy("C1", 2), body }] };
    const links: Record<number, number[]> = {};
    let refused = false;
    const { client } = repository(comments, links, {
      refuseRateLimit: (op) => {
        if (!refused && op === "TrackerComment") {
          refused = true;
          return new GitHubApiError(
            "GitHub API HTTP 403: You have exceeded a secondary rate limit",
            { code: "rate-limited", retryAfterMs: 60_000, until },
          );
        }
        return null;
      },
    });
    const clock = virtualClock();
    const first = await migrateRelations(client, { clock: clock.clock });
    expect(first.links).toEqual([
      { issue: "#1", related: "#2" },
      { issue: "#1", related: "#3" },
    ]);
    expect(first.converted).toEqual([]);
    expect(first.unmarked).toEqual([]);
    expect(first.stopped).toEqual({
      issue: "#1",
      related: ["#2", "#3"],
      comment: "C1",
      reason: "GitHub API HTTP 403: You have exceeded a secondary rate limit",
      retryAt: isoFromMs(until),
    });
    const second = await migrateRelations(client, { clock: clock.clock });
    expect(second.stopped).toBeUndefined();
    expect(second.links).toEqual([]);
    expect(second.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
      { issue: "#1", related: "#3", comment: "C1" },
    ]);
    expect(links).toEqual({ 1: [2, 3], 2: [1], 3: [1] });
  });

  it("preserves prose and marker edits made during the pacing wait", async () => {
    const comment = {
      ...legacy("C1", 2),
      body: `${legacy("C1", 2).body}\n<!-- jig:related acme/app#3 -->`,
    };
    const comments = { 1: [comment] };
    const { client } = repository(comments);
    const { clock } = virtualClock();
    const report = await migrateRelations(client, {
      clock: {
        now: clock.now,
        sleep: async (ms) => {
          comment.body =
            "Edited prose\n<!-- jig:related acme/app#2 -->\n<!-- jig:related acme/app#4 -->";
          await clock.sleep(ms);
        },
      },
    });
    expect(comment.body).toBe(
      "Edited prose\n<!-- jig:related acme/app#2 -->\n<!-- jig:related acme/app#4 -->",
    );
    expect(comments[1][1]?.body).toBe(
      "<!-- jig:related-superseded C1 acme/app#2 -->",
    );
    expect(report.converted).toEqual([
      { issue: "#1", related: "#2", comment: "C1" },
    ]);
  });

  it("leaves a comment alone when all its legacy markers have been removed", async () => {
    const comment = legacy("C1", 2);
    const { calls, client } = repository({ 1: [comment] });
    const { clock } = virtualClock();
    const report = await migrateRelations(client, {
      clock: {
        now: clock.now,
        sleep: async (ms) => {
          comment.body = "Edited prose without a marker";
          await clock.sleep(ms);
        },
      },
    });
    expect(writes(calls)).toEqual(["TrackerAddRelatesTo"]);
    expect(report.converted).toEqual([]);
    expect(comment.body).toBe("Edited prose without a marker");
  });

  it("resumes after the first page of native links without repeating any write", async () => {
    const targets = Array.from({ length: PAGE + 3 }, (_, i) => i + 2);
    const body = targets
      .map((n) => `<!-- jig:related acme/app#${n} -->`)
      .join("\n");
    const comments = { 1: [{ ...legacy("C1", 2), body }] };
    const links: Record<number, number[]> = {};
    let refused = false;
    const { calls, client, t } = repository(comments, links, {
      refuseRateLimit: (op, variables) => {
        if (
          refused ||
          op !== "TrackerAddRelatesTo" ||
          variables.relatedIssueId !== `I_${PAGE + 3}`
        )
          return null;
        refused = true;
        return new GitHubApiError("secondary limit", { code: "rate-limited" });
      },
    });
    const { clock } = virtualClock();
    const first = await migrateRelations(client, { clock });
    expect(first.stopped?.related).toEqual([`#${PAGE + 3}`]);
    expect(links[1]).toHaveLength(PAGE + 1);
    const second = await migrateRelations(client, { clock });
    expect(second.stopped).toBeUndefined();
    expect(second.links).toHaveLength(2);
    expect(second.converted).toHaveLength(targets.length);
    expect(links[1]).toEqual(targets);
    const pages = calls.filter((c) => c.op === "TrackerRelatedPages");
    expect(pages.map((c) => c.variables.after)).toEqual([String(PAGE)]);
    expect(await t.listRelations("#1")).toEqual(
      targets.map((n) => ({ type: "related", issue: `#${n}` })),
    );
    const writesBefore = writes(calls);
    await t.relate("#1", "related", `#${PAGE + 3}`);
    expect(writes(calls)).toEqual(writesBefore);
  });

  it("stops at a rate-limited author lookup before processing another comment", async () => {
    const { calls, client } = repository(
      {
        1: [legacy("C1", 2, "MEMBER", "limited"), legacy("C2", 3)],
      },
      {},
      {
        permissionRateLimit: new GitHubApiError("secondary limit", {
          code: "rate-limited",
          retryAfterMs: 2000,
        }),
      },
    );
    const { clock } = virtualClock(1000);
    const report = await migrateRelations(client, { clock });
    expect(report.stopped).toEqual({
      issue: "#1",
      related: ["#2"],
      comment: "C1",
      reason: "secondary limit",
      retryAt: isoFromMs(3000),
    });
    expect(report.skipped).toEqual([]);
    expect(calls.map((c) => c.op)).toEqual([
      "TrackerLegacyRelated",
      "TrackerCollaborator",
    ]);
  });

  it("keeps the write deadline when the wait wakes early", async () => {
    const { clock, at } = virtualClock();
    const written: number[] = [];
    const { client } = repository(
      { 1: [legacy("C1", 2)] },
      {},
      { onWrite: () => written.push(at()) },
    );
    let wokeEarly = false;
    await migrateRelations(client, {
      clock: {
        now: clock.now,
        sleep: async (ms) => {
          if (wokeEarly) await clock.sleep(ms);
          wokeEarly = true;
        },
      },
    });
    expect(written).toEqual([0, MIGRATION_WRITE_SPACING_MS]);
  });
});
