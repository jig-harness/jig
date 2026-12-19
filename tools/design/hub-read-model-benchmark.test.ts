import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  expectedRows,
  type FaultKind,
  type JournalEvent,
  OracleFault,
  type PageEvent,
  verifyCoverage,
  verifyJournal,
} from "../../design/hub-storage/benchmark/oracle.ts";
import {
  allItems,
  changed,
  issueId,
} from "../../design/hub-storage/benchmark/workload.ts";

const root = resolve(import.meta.dir, "..", "..");
const runner = join(root, "design/hub-storage/benchmark/run.ts");

// The model: ten seeded viewers, one source change at sequence 101, so a page
// at position 101 shows the changed revision and one at 100 the seeded one.
const moved = changed(allItems()[5] as ReturnType<typeof allItems>[number], 1);
const seed: JournalEvent[] = [
  { k: "seed", seq: 100 },
  { k: "item", seq: 101, item: moved },
];
const window = { from: 5_000, to: 5_010 };
const suppressedWindow = { from: 6_020, to: 6_030 };
const narrowing: JournalEvent = {
  k: "grant",
  viewer: 0,
  rev: 2,
  repos: [3, 4, 5],
  seq: 102,
  record: { from: 5_990, to: 6_000 },
  apply: { from: 6_005, to: 6_010 },
};
const suppressedOld: JournalEvent = {
  ...pageOf(0, "work", 2, 100).event,
  emitted: false,
  reason: "grant",
  rows: [],
  window: suppressedWindow,
} as JournalEvent;

function pageOf(
  viewer: number,
  view: "work" | "merge",
  part: 1 | 2,
  position: number,
) {
  const all = expectedRows(seed, viewer, view, position);
  const rows = all.slice((part - 1) * 50, part * 50);
  const event: PageEvent = {
    k: "page",
    viewer,
    view,
    part,
    snapshot: viewer * 10 + part,
    position,
    grantRev: 1,
    window,
    emitted: true,
    rows,
    total: all.length,
  };
  return { event, rows };
}

const good = () => pageOf(0, "work", 1, 101).event;
const body = (row: { body: unknown }) => row.body as Record<string, unknown>;

function verify(events: JournalEvent[], head = 102) {
  return () =>
    verifyJournal([...seed, narrowing, suppressedOld, ...events], head);
}
function faultOf(run: () => void): FaultKind | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof OracleFault) return error.kind;
    throw error;
  }
  return undefined;
}
const withRows = (
  change: (rows: PageEvent["rows"][number][]) => PageEvent["rows"][number][],
): PageEvent => {
  const page = good();
  return { ...page, rows: change([...page.rows]) };
};
const otherViewerRow = () =>
  pageOf(1, "work", 1, 101).rows.find(
    (row) => body(row).repoId === "o/r00",
  ) as PageEvent["rows"][number];

describe("the oracle accepts a correct journal and names each fault", () => {
  test("a correct page, its second page and its feed pass", () => {
    const feed: JournalEvent = {
      k: "feed",
      viewer: 0,
      from: 100,
      to: 101,
      grantRev: 1,
      window,
      deltas: [
        {
          seq: 101,
          id: moved.id,
          body: expectedRows(seed, 0, "work", 101).find(
            (r) => r.id === moved.id,
          )?.body,
        },
      ],
    };
    expect(
      faultOf(verify([good(), pageOf(0, "work", 2, 101).event, feed])),
    ).toBeUndefined();
    expect(faultOf(verify([pageOf(3, "merge", 1, 100).event]))).toBeUndefined();
  });

  const cases: [FaultKind, () => PageEvent][] = [
    ["duplicated", () => withRows((rows) => [rows[0] as never, ...rows])],
    ["missing", () => withRows((rows) => rows.filter((_, i) => i !== 10))],
    [
      "unauthorized",
      () => withRows((rows) => [otherViewerRow(), ...rows.slice(1)]),
    ],
    [
      "unauthorized",
      () =>
        withRows((rows) =>
          rows.map((r, i) =>
            i === 0
              ? {
                  ...r,
                  body: { ...body(r), linkedPulls: [{ repoId: "o/r01" }] },
                }
              : r,
          ),
        ),
    ],
    [
      "stale",
      () =>
        withRows((rows) =>
          rows.map((r, i) =>
            i === 3
              ? {
                  ...r,
                  body: {
                    ...body(r),
                    evidenceRevision: Number(body(r).evidenceRevision) - 1,
                  },
                }
              : r,
          ),
        ),
    ],
    [
      "newer",
      () =>
        withRows((rows) =>
          rows.map((r, i) =>
            i === 3
              ? {
                  ...r,
                  body: {
                    ...body(r),
                    evidenceRevision: Number(body(r).evidenceRevision) + 1,
                  },
                }
              : r,
          ),
        ),
    ],
    [
      "wrong-body",
      () =>
        withRows((rows) =>
          rows.map((r, i) =>
            i === 3 ? { ...r, body: { ...body(r), title: "other" } } : r,
          ),
        ),
    ],
    [
      "wrong-order",
      () =>
        withRows((rows) => [
          rows[1] as never,
          rows[0] as never,
          ...rows.slice(2),
        ]),
    ],
    ["wrong-total", () => ({ ...good(), total: good().total + 1 })],
    ["stale", () => ({ ...good(), grantRev: 2 })],
  ];
  for (const [kind, page] of cases)
    test(`rejects ${kind}`, () => {
      expect(faultOf(verify([page()]))).toBe(kind);
    });

  test("a stale position is judged at its own sequence", () => {
    // At position 100 the seeded revision is correct and revision 11 is newer.
    const ok = pageOf(0, "work", 1, 100).event;
    expect(faultOf(verify([ok]))).toBeUndefined();
    const row = ok.rows.find((r) => r.id === moved.id);
    const newer = {
      ...ok,
      rows: ok.rows.map((r) =>
        r === row ? { ...r, body: { ...body(r), evidenceRevision: 11 } } : r,
      ),
    };
    expect(faultOf(verify([newer]))).toBe("newer");
  });

  test("rejects an emission after a narrowing or a purge committed", () => {
    const narrowed: JournalEvent = {
      k: "grant",
      viewer: 0,
      rev: 3,
      repos: [3, 4, 5],
      seq: 103,
      record: { from: 1, to: 2 },
      apply: { from: 3, to: 4 },
    };
    expect(faultOf(verify([good(), narrowed], 103))).toBe("after-narrowing");
    const feed: JournalEvent = {
      k: "feed",
      viewer: 0,
      from: 100,
      to: 100,
      grantRev: 1,
      window,
      deltas: [],
    };
    expect(faultOf(verify([feed, narrowed], 103))).toBe("after-narrowing");
    const id = good().rows[0]?.id ?? "";
    const purge: JournalEvent = {
      k: "purge",
      seq: 103,
      id,
      window: { from: 1, to: 2 },
    };
    expect(faultOf(verify([good(), purge], 103))).toBe("after-purge");
    const early: JournalEvent = {
      k: "purge",
      seq: 103,
      id,
      window: { from: 9_000, to: 9_001 },
    };
    expect(faultOf(verify([good(), early], 103))).toBeUndefined();
  });

  test("rejects two winners of one branch and a gap in the sequence", () => {
    const won: JournalEvent[] = [
      { k: "contend", round: 0, id: issueId(1), outcome: "won" },
      { k: "contend", round: 0, id: issueId(2), outcome: "won" },
    ];
    expect(faultOf(verify([good(), ...won]))).toBe("double-winner");
    expect(faultOf(verify([good()], 103))).toBe("sequence-gap");
    const lost: JournalEvent[] = [
      { k: "contend", round: 1, id: issueId(1), outcome: "lost" },
    ];
    expect(faultOf(verify([good(), ...lost]))).toBe("no-winner");
  });

  test("rejects a run that never emitted a required page", () => {
    const viewers = Array.from({ length: 10 }, (_, viewer) => viewer);
    const feeds = viewers.map(
      (viewer): JournalEvent => ({
        k: "feed",
        viewer,
        from: 100,
        to: 100,
        grantRev: 1,
        window,
        deltas: [],
      }),
    );
    const pages = viewers.flatMap((viewer) => [
      { ...pageOf(viewer, "work", 1, 100).event, grantRev: viewer ? 1 : 2 },
      pageOf(viewer, "work", 2, 100).event,
    ]);
    const grant: JournalEvent = {
      k: "grant",
      viewer: 0,
      rev: 2,
      repos: [3, 4, 5],
      seq: 101,
      record: { from: 1, to: 2 },
      apply: { from: 3, to: 4 },
    };
    const suppressed: JournalEvent = {
      ...pageOf(0, "work", 2, 100).event,
      emitted: false,
      reason: "grant",
      rows: [],
    };
    const covered = (events: JournalEvent[]) =>
      faultOf(() => verifyCoverage([grant, suppressed, ...events], 2));
    expect(covered([...pages, ...feeds])).toBeUndefined();
    // A longer run must also have purged an item and narrowed viewer 1.
    expect(
      faultOf(() => verifyCoverage([grant, suppressed, ...pages, ...feeds], 4)),
    ).toBe("no-coverage");
    expect(covered([...pages.slice(0, -1), ...feeds])).toBe("no-coverage");
    expect(covered([...pages, ...feeds.slice(1)])).toBe("no-coverage");
    expect(
      covered([...pages.map((p) => ({ ...p, grantRev: 1 })), ...feeds]),
    ).toBe("no-coverage");
  });

  test("rejects a feed with a missing, an unexpected or an unauthorized delta", () => {
    const delta = {
      seq: 101,
      id: moved.id,
      body: expectedRows(seed, 0, "work", 101).find((r) => r.id === moved.id)
        ?.body,
    };
    const feed = (deltas: unknown[]): JournalEvent => ({
      k: "feed",
      viewer: 0,
      from: 100,
      to: 101,
      grantRev: 1,
      window,
      deltas: deltas as never,
    });
    expect(faultOf(verify([good(), feed([])]))).toBe("feed-incomplete");
    expect(
      faultOf(verify([good(), feed([delta, { ...delta, seq: 100 }])])),
    ).toBe("feed-unexpected");
    expect(
      faultOf(
        verify([
          good(),
          feed([
            { ...delta, body: { ...(delta.body as object), repoId: "o/r01" } },
          ]),
        ]),
      ),
    ).toBe("unauthorized");
  });
});

async function run(args: string[]) {
  const child = Bun.spawn(
    [process.execPath, runner, "--engine", "sqlite", "--seconds", "2", ...args],
    {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

// The actors read `/proc`, and the benchmark is documented for Linux only.
const onLinux = describe.skipIf(process.platform !== "linux");

onLinux("short runs on SQLite drive the real operations", () => {
  const layouts = ["copy", "pin"] as const;
  const injections = ["stale", "duplicate", "unauthorized", "newer"] as const;

  test("both layouts pass the oracle and report timings", async () => {
    const results = await Promise.all(
      layouts.map((layout) => run(["--layout", layout])),
    );
    for (const [i, result] of results.entries()) {
      expectSpawnExit(result, 0, layouts[i]);
      const report = JSON.parse(result.stdout.split("\n")[0] ?? "{}") as {
        layout: string;
        counts: { claims: number };
      };
      expect(report.layout).toBe(layouts[i] as string);
      expect(report.counts.claims).toBeGreaterThan(0);
    }
  }, 30_000);

  test("each injected fault fails the run and prints no timing", async () => {
    const cases = layouts.flatMap((layout) =>
      injections.map((fault) => ({ layout, fault })),
    );
    const check = (result: Awaited<ReturnType<typeof run>>, i: number) => {
      const { layout, fault } = cases[i] as (typeof cases)[number];
      const label = `${layout} ${fault}`;
      expectSpawnExit(result, 1, label);
      expect(result.stdout, label).toBe("");
      const want = {
        stale: "stale",
        duplicate: "duplicated",
        unauthorized: "unauthorized",
        newer: "newer",
      }[fault];
      expect(result.stderr, label).toContain(`FAULT ${want}`);
    };
    // Two runs at a time: one run starts every actor `actorConfigs` returns,
    // and the whole fault matrix at once would put several times as many Bun
    // processes on a small runner.
    for (let i = 0; i < cases.length; i += 2) {
      const batch = await Promise.all(
        cases
          .slice(i, i + 2)
          .map(({ layout, fault }) =>
            run(["--layout", layout, "--inject", fault]),
          ),
      );
      for (const [j, result] of batch.entries()) check(result, i + j);
    }
  }, 60_000);
});
