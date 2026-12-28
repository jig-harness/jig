/**
 * fleet-health-sources.test.ts — the sensor's I/O layer, against a
 * fake `gh` and the Linear tracker adapter over a fake transport.
 *
 * Each of these guards a way an INPUT could shrink or lie without the report
 * saying so, which is the failure that matters most in a tool whose whole value
 * is honesty:
 *
 *  - the REST listing's paging, stop condition and cap;
 *  - the GraphQL budget probe, which must read an exhausted budget as 0 (the REST
 *    `rate_limit` endpoint was measured reporting ample budget while GraphQL was
 *    refusing);
 *  - a file listing at GitHub's cap, which is a prefix and must fail;
 *  - the verdict recognizer (last line, newest wins, trusted authors only);
 *  - tracker reads, which must fail on an unreadable node rather than drop it;
 *  - the change-area classifier over a fixture catalog.
 *
 * No network.
 */

import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { parseIssueFact } from "../../../packages/harness/src/shared/tracker/linear.ts";
import { parseConfig } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-config.ts";
import {
  BudgetError,
  type RestSpendGate,
  type RestSpendReservation,
} from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-budget.ts";
import {
  fetchPrBody,
  fetchPrFiles,
  fetchReviewedHeads,
  type Gh,
  graphqlBudget,
  listCandidatePrs,
  makeClassifier,
} from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-sources.ts";

const REPO = { owner: "o", name: "r" };
const WIN = {
  sinceMs: Date.parse("2026-09-01T00:00:00Z"),
  untilMs: Date.parse("2026-09-15T00:00:00Z"),
};

function ok(stdout: string) {
  return {
    code: 0,
    stdout,
    stderr: "",
    timedOut: false,
    bufferExceeded: false,
    spawnFailed: false,
  };
}
function bad(code = 1) {
  return {
    code,
    stdout: "",
    stderr: "",
    timedOut: false,
    bufferExceeded: false,
    spawnFailed: false,
  };
}
function gh(handler: (args: string[]) => ReturnType<typeof ok>): Gh {
  return (async (args: string[]) => handler(args)) as unknown as Gh;
}

function rest(number: number, over: Record<string, unknown> = {}) {
  return {
    number,
    title: `pr ${number}`,
    body: "",
    state: "closed",
    created_at: "2026-09-05T00:00:00Z",
    updated_at: "2026-09-10T00:00:00Z",
    closed_at: "2026-09-10T00:00:00Z",
    merged_at: null,
    ...over,
  };
}

describe("listCandidatePrs (REST)", () => {
  it("keeps PRs that existed during the window and drops those closed before it or created after it", async () => {
    const rows = [
      rest(1),
      rest(2, {
        closed_at: "2026-08-01T00:00:00Z",
        updated_at: "2026-09-02T00:00:00Z",
      }),
      rest(3, { created_at: "2026-09-20T00:00:00Z" }),
      rest(4, { state: "open", closed_at: null }),
      rest(5, { merged_at: "2026-09-11T00:00:00Z" }),
    ];
    const c = await listCandidatePrs(
      REPO,
      WIN,
      100,
      gh(() => ok(JSON.stringify(rows))),
    );
    expect(c.prs.map((p) => p.number).sort()).toEqual([1, 4, 5]);
    expect(c.prs.find((p) => p.number === 5)?.state).toBe("MERGED");
    expect(c.prs.find((p) => p.number === 4)?.state).toBe("OPEN");
    expect(c.prs.find((p) => p.number === 1)?.state).toBe("CLOSED");
    expect(c.capped).toBe(false);
  });

  it("stops paging at the first page that ends behind the window", async () => {
    const pages: number[] = [];
    const full = (start: number, updated: string) =>
      Array.from({ length: 100 }, (_, i) =>
        rest(start + i, { updated_at: updated }),
      );
    const c = await listCandidatePrs(
      REPO,
      WIN,
      1000,
      gh((args) => {
        const page = Number(/[&?]page=(\d+)/.exec(args[1] ?? "")?.[1]);
        pages.push(page);
        return ok(
          JSON.stringify(
            page === 1
              ? full(1000, "2026-09-10T00:00:00Z")
              : full(2000, "2026-08-01T00:00:00Z"),
          ),
        );
      }),
    );
    // pages 1 and 2 to reach the window's edge, then page 1 again for anything
    // updated while the walk ran
    expect(pages).toEqual([1, 2, 1]);
    expect(c.prs.length).toBeGreaterThan(0);
  });

  it("charges each listing page against the reserve, and a refused page stops the walk as a prefix", async () => {
    const full = (start: number) =>
      Array.from({ length: 100 }, (_, i) =>
        rest(start + i, { updated_at: "2026-09-10T00:00:00Z" }),
      );
    const asked: number[] = [];
    let charged = 0;
    const gate = {
      charge: async () => {
        charged += 1;
        // The first page fits; every later charge would spend the floor.
        return charged > 1 ? "below the floor reserved" : permit;
      },
    };
    const c = await listCandidatePrs(
      REPO,
      WIN,
      1000,
      gh((args) => {
        const page = Number(/[&?]page=(\d+)/.exec(args[1] ?? "")?.[1]);
        asked.push(page);
        return ok(JSON.stringify(full(1000 + (page - 1) * 100)));
      }),
      gate,
    );
    // Only page 1 was asked for: page 2's charge was refused before the call,
    // and the closing re-read's charge was too.
    expect(asked).toEqual([1]);
    expect(c.floorStopped).toBe(true);
    expect(c.capped).toBe(false);
    expect(c.prs).toHaveLength(100);
  });

  it("tells a refused closing re-read from a stopped walk: the walk read every page it needed", async () => {
    const asked: number[] = [];
    let charged = 0;
    const gate = {
      charge: async () => {
        charged += 1;
        // The walk's one page fits; the closing re-read would spend the floor.
        return charged > 1 ? "below the floor reserved" : permit;
      },
    };
    const c = await listCandidatePrs(
      REPO,
      WIN,
      1000,
      gh((args) => {
        asked.push(Number(/[&?]page=(\d+)/.exec(args[1] ?? "")?.[1]));
        return ok(JSON.stringify([rest(1), rest(2)]));
      }),
      gate,
    );
    expect(asked).toEqual([1]);
    expect(charged).toBe(2);
    expect(c.floorStopped).toBe(false);
    expect(c.rereadStopped).toBe(true);
    expect(c.prs.map((p) => p.number).sort()).toEqual([1, 2]);
  });

  it("reports itself capped when the page cap or the limit bites, rather than truncating quietly", async () => {
    const always = gh(() =>
      ok(
        JSON.stringify(
          Array.from({ length: 100 }, (_, i) =>
            rest(i + 1, { updated_at: "2026-09-10T00:00:00Z" }),
          ),
        ),
      ),
    );
    const cappedByPages = await listCandidatePrs(REPO, WIN, 1_000_000, always);
    expect(cappedByPages.capped).toBe(true);
    const cappedByLimit = await listCandidatePrs(
      REPO,
      WIN,
      3,
      gh(() => ok(JSON.stringify([rest(1), rest(2), rest(3), rest(4)]))),
    );
    expect(cappedByLimit.capped).toBe(true);
    expect(cappedByLimit.prs).toHaveLength(3);
  });

  it("fails on an unreadable page or row instead of returning a shorter population", async () => {
    await expect(
      listCandidatePrs(
        REPO,
        WIN,
        10,
        gh(() => bad()),
      ),
    ).rejects.toThrow(/failed on page 1/);
    await expect(
      listCandidatePrs(
        REPO,
        WIN,
        10,
        gh(() => ok("{oops")),
      ),
    ).rejects.toThrow(/unparsable/);
    await expect(
      listCandidatePrs(
        REPO,
        WIN,
        10,
        gh(() => ok("{}")),
      ),
    ).rejects.toThrow(/not an array/);
    await expect(
      listCandidatePrs(
        REPO,
        WIN,
        10,
        gh(() => ok(JSON.stringify([rest(1, { created_at: undefined })]))),
      ),
    ).rejects.toThrow(/not a timestamp/);
    await expect(
      listCandidatePrs(
        REPO,
        WIN,
        10,
        gh(() => ok(JSON.stringify([{ title: "x" }]))),
      ),
    ).rejects.toThrow(/no usable PR number/);
  });
});

describe("listCandidatePrs — malformed REST rows fail the read", () => {
  const rejects = (over: Record<string, unknown>, re: RegExp) =>
    expect(
      listCandidatePrs(
        REPO,
        WIN,
        10,
        gh(() => ok(JSON.stringify([rest(1, over)]))),
      ),
    ).rejects.toThrow(re);

  it("rejects a non-string or unparseable merged_at/closed_at instead of reading it as null", async () => {
    await rejects({ merged_at: 12345 }, /merged_at is not a timestamp/);
    await rejects({ closed_at: "soon" }, /closed_at is not a timestamp/);
  });

  it("rejects an ABSENT merged_at/closed_at — REST sends an explicit null, never omits the key", async () => {
    for (const field of ["merged_at", "closed_at"]) {
      const row: Record<string, unknown> = rest(1, {});
      delete row[field];
      await expect(
        listCandidatePrs(
          REPO,
          WIN,
          10,
          gh(() => ok(JSON.stringify([row]))),
        ),
      ).rejects.toThrow(new RegExp(`${field} is not a timestamp`));
    }
  });

  it("rejects an unparseable created_at/updated_at", async () => {
    await rejects({ created_at: "not-a-date" }, /not a timestamp/);
    await rejects({ updated_at: "yesterday" }, /not a timestamp/);
  });

  it("rejects a missing or unknown state instead of reading it as CLOSED", async () => {
    await rejects({ state: undefined }, /state is not open\/closed/);
    await rejects({ state: "draft" }, /state is not open\/closed/);
  });
});

describe("listCandidatePrs — a list that moves while it is read", () => {
  it("keeps one row per PR when a row reappears across a page boundary", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) =>
      rest(500 + i, { updated_at: "2026-09-10T00:00:00Z" }),
    );
    // the last row of page 1 shifted onto page 2 because something was updated meanwhile
    const page2 = [
      page1[99],
      rest(9, {
        updated_at: "2026-08-01T00:00:00Z",
        closed_at: "2026-08-01T00:00:00Z",
      }),
    ];
    const c = await listCandidatePrs(
      REPO,
      WIN,
      1000,
      gh((args) =>
        ok(JSON.stringify(/[&?]page=1$/.test(args[1] ?? "") ? page1 : page2)),
      ),
    );
    expect(c.prs.filter((p) => p.number === 599)).toHaveLength(1);
    expect(new Set(c.prs.map((p) => p.number)).size).toBe(c.prs.length);
  });

  it("picks up a PR updated mid-walk that moved in front of the page already read", async () => {
    let call = 0;
    const late = rest(777, {
      state: "open",
      closed_at: null,
      updated_at: "2026-09-14T00:00:00Z",
    });
    const c = await listCandidatePrs(
      REPO,
      WIN,
      1000,
      gh(() => {
        call++;
        // first read of page 1 predates the update; the final re-read of page 1 has it
        return ok(JSON.stringify(call === 1 ? [rest(1)] : [late, rest(1)]));
      }),
    );
    expect(c.prs.map((p) => p.number).sort((a, b) => a - b)).toEqual([1, 777]);
  });

  it("keeps a PR the final page-one reread pulled in even when the walk already filled the limit", async () => {
    let call = 0;
    const late = rest(777, {
      state: "open",
      closed_at: null,
      updated_at: "2026-09-14T00:00:00Z",
    });
    const c = await listCandidatePrs(
      REPO,
      WIN,
      2,
      gh(() => {
        call++;
        return ok(
          JSON.stringify(
            call === 1 ? [rest(1), rest(2)] : [late, rest(1), rest(2)],
          ),
        );
      }),
    );
    expect(c.capped).toBe(true);
    expect(c.prs.map((p) => p.number)).toContain(777);
    expect(c.prs).toHaveLength(2);
  });

  it("does not treat an old, idle open PR as activity in the window", async () => {
    const idle = rest(8, {
      state: "open",
      closed_at: null,
      updated_at: "2026-08-01T00:00:00Z",
    });
    const c = await listCandidatePrs(
      REPO,
      WIN,
      100,
      gh(() => ok(JSON.stringify([idle]))),
    );
    expect(c.prs).toEqual([]);
  });
});

describe("graphqlBudget", () => {
  it("reads the remaining budget from GraphQL itself", async () => {
    const b = await graphqlBudget(
      gh(() =>
        ok(
          JSON.stringify({
            data: {
              rateLimit: { remaining: 4200, resetAt: "2026-09-29T14:44:28Z" },
            },
          }),
        ),
      ),
    );
    expect(b).toEqual({ remaining: 4200, resetAt: "2026-09-29T14:44:28Z" });
  });

  it("reads an exhausted budget, which answers with a RATE_LIMIT error, as 0 remaining", async () => {
    const b = await graphqlBudget(
      gh(() =>
        ok(
          JSON.stringify({
            errors: [
              {
                type: "RATE_LIMIT",
                message: "API rate limit already exceeded",
              },
            ],
          }),
        ),
      ),
    );
    expect(b?.remaining).toBe(0);
  });

  it("answers null — not a healthy number — when the probe is unreadable", async () => {
    expect(await graphqlBudget(gh(() => ok("nope")))).toBeNull();
    expect(
      await graphqlBudget(gh(() => ok(JSON.stringify({ data: {} })))),
    ).toBeNull();
  });
});

/** A `gh api -i` answer: the status line, an ETag, and the body. */
function http(body: unknown, status = 200) {
  return ok(
    `HTTP/2.0 ${status} OK\r\nEtag: "e"\r\n\r\n${typeof body === "string" ? body : JSON.stringify(body)}`,
  );
}
/** The REST path a conditional read asked for: its last argument. */
const pathOf = (args: string[]) => args[args.length - 1] ?? "";
const pageOf = (args: string[]) =>
  Number(/[&?]page=(\d+)/.exec(pathOf(args))?.[1]);
const file = (i: number) => ({
  filename: `f${i}.ts`,
  additions: 1,
  deletions: 0,
});

describe("fetchPrFiles", () => {
  it("parses added and deleted lines per file", async () => {
    const files = await fetchPrFiles(
      REPO,
      7,
      gh(() =>
        http([
          { filename: "a.ts", additions: 3, deletions: 1 },
          { filename: "b/c.md", additions: 0, deletions: 9 },
        ]),
      ),
    );
    expect(files).toEqual([
      { path: "a.ts", additions: 3, deletions: 1 },
      { path: "b/c.md", additions: 0, deletions: 9 },
    ]);
  });

  it("fails at GitHub's file cap, where the list is a truncated prefix", async () => {
    // GitHub stops listing a pull request's files at 3,000. Those counts are
    // written here as the external fact they are, never read from the constant
    // under test: a fake that answers a full page forever, or one sized from
    // the cap itself, passes whatever that cap became.
    const listing = (count: number) => (args: string[]) => {
      const first = (pageOf(args) - 1) * 100;
      return http(
        Array.from({ length: Math.min(100, count - first) }, (_, i) =>
          file(first + i),
        ),
      );
    };
    await expect(fetchPrFiles(REPO, 7, gh(listing(3000)))).rejects.toThrow(
      /truncated/,
    );
    expect(await fetchPrFiles(REPO, 7, gh(listing(2999)))).toHaveLength(2999);
  });

  it("fails on an unreadable row or command rather than skipping it", async () => {
    for (const row of [
      { filename: "a.ts", additions: "x", deletions: 1 },
      { filename: "a.ts", deletions: 1 },
      { filename: "a.ts", additions: 1, deletions: null },
      { filename: "a.ts", additions: -1, deletions: 1 },
      { filename: "a.ts", additions: 1.5, deletions: 1 },
      { filename: "", additions: 1, deletions: 1 },
      { additions: 1, deletions: 1 },
    ]) {
      await expect(
        fetchPrFiles(
          REPO,
          7,
          gh(() => http([row])),
        ),
      ).rejects.toThrow(/unreadable file row/);
    }
    await expect(
      fetchPrFiles(
        REPO,
        7,
        gh(() => bad()),
      ),
    ).rejects.toThrow(/could not list/);
    await expect(
      fetchPrFiles(
        REPO,
        7,
        gh(() => http("{}")),
      ),
    ).rejects.toThrow(/could not list.*not a list/);
  });

  it("reads files a page at a time, charging each page, with no unbounded --paginate", async () => {
    const charges: number[] = [];
    const gate: RestSpendGate = {
      charge: async (n = 1) => {
        charges.push(n);
        return permit;
      },
    };
    const sawPaginate: boolean[] = [];
    const files = await fetchPrFiles(
      REPO,
      7,
      gh((args) => {
        sawPaginate.push(args.includes("--paginate"));
        return http(
          pageOf(args) === 1
            ? Array.from({ length: 100 }, (_, i) => file(i))
            : [file(100), file(101)],
        );
      }),
      gate,
    );
    expect(sawPaginate.every((saw) => !saw)).toBe(true);
    expect(charges).toEqual([1, 1]);
    expect(files).toHaveLength(102);
    expect(files[100]).toEqual({ path: "f100.ts", additions: 1, deletions: 0 });
  });

  it("stops at the floor before a page is requested: the refusal spends no request", async () => {
    let charged = 0;
    const gate: RestSpendGate = {
      charge: async () => {
        charged += 1;
        return charged > 1
          ? "spending 1 more REST request(s) would spend the floor"
          : permit;
      },
    };
    const asked: number[] = [];
    await expect(
      fetchPrFiles(
        REPO,
        7,
        gh((args) => {
          asked.push(pageOf(args));
          return http(Array.from({ length: 100 }, (_, i) => file(i)));
        }),
        gate,
      ),
    ).rejects.toThrow(BudgetError);
    expect(asked).toEqual([1]);
  });
});

/** A permitted charge's reservation: the fake reads settle nothing. */
const permit: RestSpendReservation = { settled: () => undefined };

describe("fetchReviewedHeads (REST, a page at a time)", () => {
  const reviews = (ids: ReadonlyArray<string | null>) =>
    ids.map((commit_id, i) => ({ id: i + 1, commit_id }));

  it("unions commit ids across pages and stops at a short page, with no unbounded --paginate", async () => {
    const charges: number[] = [];
    const gate: RestSpendGate = {
      charge: async (n = 1) => {
        charges.push(n);
        return permit;
      },
    };
    const sawPaginate: boolean[] = [];
    const asked: number[] = [];
    const heads = await fetchReviewedHeads(
      REPO,
      7,
      gh((args) => {
        sawPaginate.push(args.includes("--paginate"));
        const page = pageOf(args);
        asked.push(page);
        return http(
          page === 1
            ? // A full page: 100 ids over 50 distinct commits.
              reviews(Array.from({ length: 100 }, (_, i) => `c${i % 50}`))
            : reviews(["c0", "c100", "c101"]),
        );
      }),
      gate,
    );
    expect(sawPaginate.every((saw) => !saw)).toBe(true);
    expect(asked).toEqual([1, 2]);
    expect(charges).toEqual([1, 1]);
    expect(heads).toBe(52);
  });

  it("is unreadable when a page or a row does not read", async () => {
    expect(
      await fetchReviewedHeads(
        REPO,
        7,
        gh(() => bad()),
      ),
    ).toBeNull();
    expect(
      await fetchReviewedHeads(
        REPO,
        7,
        gh(() => http("{}")),
      ),
    ).toBeNull();
    expect(
      await fetchReviewedHeads(
        REPO,
        7,
        gh(() => http([{ id: 1, commit_id: 5 }])),
      ),
    ).toBeNull();
    // GitHub's `null` commit is one commit of its own, not a failure.
    expect(
      await fetchReviewedHeads(
        REPO,
        7,
        gh(() => http(reviews([null, null, "c1"]))),
      ),
    ).toBe(2);
  });

  it("stops at the floor before a page is requested: the refusal spends no request", async () => {
    let charged = 0;
    const gate: RestSpendGate = {
      charge: async () => {
        charged += 1;
        return charged > 1
          ? "spending 1 more REST request(s) would spend the floor"
          : permit;
      },
    };
    const asked: number[] = [];
    await expect(
      fetchReviewedHeads(
        REPO,
        7,
        gh((args) => {
          asked.push(pageOf(args));
          return http(reviews(Array.from({ length: 100 }, (_, i) => `c${i}`)));
        }),
        gate,
      ),
    ).rejects.toThrow(BudgetError);
    expect(asked).toEqual([1]);
  });
});

describe("the change-area classifier", () => {
  const FIXTURES = join(import.meta.dir, "fixtures");
  const raw = {
    version: 1,
    window: { days: 14 },
    progress: {
      product_areas: ["api", "web"],
      weights: { merged_product_pr: 1, criterion_closed: 1, epic_accepted: 1 },
    },
    ceremony: {
      free_rounds: 3,
      weights: {
        rounds_beyond_free: 1,
        followups_minted: 1,
        sdlc_issues_opened: 1,
      },
      unmeasured: { handoffs: "no durable record" },
    },
    signals: {
      stuck_epic: { days: 14 },
      ceremony_ratio: { suspect_at: 5, high_at: 10, min_ceremony: 5 },
      followup_depth: { suspect_at: 2, max_walk: 6 },
      delivery_system_share: { suspect_at: null },
      review_carousel: {
        min_rounds: 12,
        high_rounds: 25,
        min_post_review_share: 0.45,
      },
    },
    lifecycle: { cooldown_days: 14 },
    labels: { delivery_system: "delivery-system" },
  };
  const cfg = {
    ...parseConfig(raw),
    catalogPath: join(FIXTURES, "change-areas-catalog.yaml"),
  };

  it("knows a delivery-system area from the catalog and claims .claude/skills/** is not yet one", async () => {
    const c = await makeClassifier(cfg);
    const r = c.classify([
      { path: "src/api/routes/x.ts", additions: 10, deletions: 0 },
      { path: "tools/delivery/foo.ts", additions: 5, deletions: 5 },
      {
        path: ".claude/skills/drive-pr/scripts/x.ts",
        additions: 7,
        deletions: 3,
      },
    ]);
    expect(r.productPr).toBe(true);
    expect(r.deliveryLines).toBe(10);
    expect(r.unclaimedSkillLines).toBe(10);
    expect(r.totalLines).toBe(30);
  });

  it("does not count a PR touching only delivery-system files as product progress", async () => {
    const c = await makeClassifier(cfg);
    expect(
      c.classify([
        { path: "tools/delivery/foo.ts", additions: 1, deletions: 0 },
      ]).productPr,
    ).toBe(false);
  });

  it("reports an unconfigured catalog, an unknown product area and a missing delivery label", async () => {
    await expect(makeClassifier({ ...cfg, catalogPath: null })).rejects.toThrow(
      /drive.change_areas_catalog/,
    );
    await expect(
      makeClassifier({
        ...cfg,
        progress: { ...cfg.progress, productAreas: ["api", "mobile"] },
      }),
    ).rejects.toThrow(/mobile/);
    await expect(
      makeClassifier({
        ...cfg,
        labels: { ...cfg.labels, deliverySystem: "nope" },
      }),
    ).rejects.toThrow(/'nope'/);
    const noDelivery = await makeClassifier({
      ...cfg,
      labels: { ...cfg.labels, deliverySystem: null },
    });
    expect(
      noDelivery.classify([
        { path: "tools/delivery/foo.ts", additions: 4, deletions: 0 },
      ]).deliveryLines,
    ).toBe(0);
  });
});

// ── The issue tracker ───────────────────────────────────────────────────────

describe("malformed source fields fail the read instead of reading as empty", () => {
  const issueNode = (over: Record<string, unknown>) => ({
    identifier: "ENG-1",
    createdAt: "2026-09-01T00:00:00Z",
    state: { type: "completed" },
    completedAt: "2026-09-10T00:00:00Z",
    labels: { nodes: [], pageInfo: { hasNextPage: false } },
    ...over,
  });

  it("rejects a REST pull whose body is present but not a string, and keeps a null body empty", async () => {
    const list = (body: unknown) =>
      listCandidatePrs(
        REPO,
        WIN,
        1000,
        gh(() => ok(JSON.stringify([rest(1, { body })]))),
      );
    await expect(list(42)).rejects.toThrow(/body is not a string/);
    // an ABSENT body is a malformed row, unlike GitHub's explicit null
    const { body: _absent, ...noBody } = rest(1);
    await expect(
      listCandidatePrs(
        REPO,
        WIN,
        1000,
        gh(() => ok(JSON.stringify([noBody]))),
      ),
    ).rejects.toThrow(/body is not a string/);
    expect((await list(null)).prs[0]?.body).toBe("");
  });

  it("reads a PR body as unreadable when it is missing or not a string, and empty when null", async () => {
    const read = (stdout: string) =>
      fetchPrBody(
        REPO,
        1,
        gh(() => http(stdout)),
      );
    expect(await read('{"body":null}')).toBe("");
    expect(await read('{"body":"x"}')).toBe("x");
    expect(await read('{"body":7}')).toBeNull();
    expect(await read("{}")).toBeNull();
    expect(await read("[]")).toBeNull();
  });

  it("reads a PR body from the resolved repository, never the working directory's remotes", async () => {
    let seen: string[] = [];
    await fetchPrBody(
      REPO,
      7,
      gh((args) => {
        seen = args;
        return http('{"body":"x"}');
      }),
    );
    expect(pathOf(seen)).toBe("repos/o/r/pulls/7");
  });

  it("refuses an issue with a malformed completedAt or an unreadable state type", () => {
    expect(() => parseIssueFact(issueNode({ completedAt: "nope" }))).toThrow(
      /completedAt/,
    );
    expect(() => parseIssueFact(issueNode({ completedAt: 5 }))).toThrow(
      /completedAt/,
    );
    expect(() => parseIssueFact(issueNode({ state: {} }))).toThrow(
      /state\.type/,
    );
    expect(
      parseIssueFact(issueNode({ completedAt: null })).completedAt,
    ).toBeNull();
    // ABSENT is not null: the field is requested, so an omitted key would
    // silently drop a progress unit.
    const { completedAt: _omitted, ...withoutCompletedAt } = issueNode({});
    expect(() => parseIssueFact(withoutCompletedAt)).toThrow(/completedAt/);
  });

  it("replaces a retained row with the fresher final page-one reread of the same PR", async () => {
    let call = 0;
    const c = await listCandidatePrs(
      REPO,
      WIN,
      1000,
      gh(() => {
        call++;
        return ok(
          JSON.stringify([
            call === 1
              ? rest(5, { body: "old" })
              : rest(5, { body: "new", updated_at: "2026-09-14T00:00:00Z" }),
          ]),
        );
      }),
    );
    expect(c.prs.find((p) => p.number === 5)?.body).toBe("new");
  });
});
