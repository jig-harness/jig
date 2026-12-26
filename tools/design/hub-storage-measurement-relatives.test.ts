// The same evidence gives the same totals, however its rows are stored. The
// first report of a run decides the run above it, so every read that gives the
// reports of a run, or what is left of them, reads them in an order of its own.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { countingReport } from "../../packages/hub/src/storage/measurement/delivered.ts";
import type { Evidence } from "../../packages/hub/src/storage/measurement/model.ts";
import {
  relativesOf,
  samplesOf,
} from "../../packages/hub/src/storage/measurement/samples.ts";
import {
  claimOf,
  DAY,
  DAY_ONE,
  type Delivery,
  deliveryOf,
  HOUR,
  lineOf,
  type MeasuredHub,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { onPostgres } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

type Report = NonNullable<Parameters<MeasuredHub["report"]>[1]>;

const PROPOSAL = { resultKind: "proposal" } as object;
const TOKENS = { usage: usageOf(lineOf()) };

const workOf = (name: string): Delivery => ({
  ...deliveryOf(name, "repository", "d"),
  leaseId: Buffer.from(name.padEnd(16)).toString("hex"),
});

interface Sent {
  readonly work: Delivery;
  readonly report: Report;
}
const sent = (name: string, report: Report): Sent => ({
  work: workOf(name),
  report,
});

interface Total {
  readonly period: string;
  readonly binding: string;
  readonly measure: string;
  readonly dimensions: string;
  readonly stats: string;
  readonly withdrawn: number;
}

/** Every stored total of the runs and their claims, in days and months. */
const runTotals = (f: Fixture) =>
  f.db
    .query<Total, []>(
      `SELECT resolution||' '||start_ms||' '||definition AS period,binding,measure,dimensions,stats,
          withdrawn_ms IS NOT NULL AS withdrawn FROM period_summary WHERE p='work'
        ORDER BY resolution,start_ms,binding,measure,dimensions`,
    )
    .all();

/** Other work of the repository, whose late report counts day one again. */
const LATE = workOf("late");

async function started(
  f: Fixture,
  reports: readonly Sent[],
  others: readonly Delivery[] = [],
) {
  const m = await startedHub(f);
  const works = new Map(
    [...others, ...reports.map(({ work }) => work)].map((w) => [w.workId, w]),
  );
  for (const work of works.values()) {
    await m.readIssue(work);
    await m.startAttempt(work, 1, [work.issue]);
  }
  for (const { work, report } of reports)
    assert((await m.report(work, report)).ok);
  return m;
}

/** The totals of these reports once their days are counted, and counted
 * again for a late report when one is asked for. */
async function totalsOf(
  reports: readonly Sent[],
  {
    before,
    late = false,
  }: { before?: (f: Fixture) => void; late?: boolean } = {},
) {
  using f = recoveryFixture();
  const m = await started(f, reports, late ? [LATE] : []);
  using _hub = m.hub;
  before?.(f);
  m.clock.ms = DAY_ONE + 3 * DAY;
  await m.settle();
  if (late) {
    assert(
      (await m.report(LATE, { completedAtMs: DAY_ONE + 4 * HOUR, ...TOKENS }))
        .ok,
      "expected the late report",
    );
    await m.settle();
  }
  return runTotals(f);
}

const holder = (run: string, report: Report = TOKENS) =>
  runOf(run, { includesChildren: true, ...(report.runEvidence ?? {}) });

/** A run above whose figures hold those below, a run that names it in some of
 * its reports, and a run below that with tokens of its own. */
const between = (middle: readonly Sent[]) => [
  sent("top", {
    completedAtMs: DAY_ONE + HOUR,
    runEvidence: holder("top"),
    ...TOKENS,
  }),
  ...middle,
  sent("bottom", {
    completedAtMs: DAY_ONE + 3 * HOUR,
    runEvidence: runOf("bottom", { parentRunId: "middle" }),
    ...TOKENS,
  }),
];

const middleOf = (names: { proposal: boolean; terminal: boolean }) => [
  sent("middle", {
    ...PROPOSAL,
    completedAtMs: DAY_ONE + 2 * HOUR,
    runEvidence: runOf("middle", names.proposal ? { parentRunId: "top" } : {}),
  }),
  sent("middle", {
    completedAtMs: DAY_ONE + 2 * HOUR,
    runEvidence: runOf("middle", names.terminal ? { parentRunId: "top" } : {}),
  }),
];

/** The day's input tokens of the runs: the top run's alone while it holds the
 * run below. */
const inputTokens = (totals: readonly Total[]) =>
  totals
    .filter(
      ({ period, measure, dimensions }) =>
        period.startsWith("day ") &&
        measure === "input-tokens" &&
        dimensions.includes("model"),
    )
    .map(({ stats }) => JSON.parse(stats).total);

for (const named of ["proposal", "terminal"] as const)
  test(`the run above that only the ${named} report names holds the run below in either stored order`, async () => {
    const found = [];
    for (const reversed of [false, true]) {
      const middle = middleOf({
        proposal: named === "proposal",
        terminal: named === "terminal",
      });
      found.push(await totalsOf(between(reversed ? middle.reverse() : middle)));
    }
    expect(found.map(inputTokens)).toEqual([[100], [100]]);
    expect(found[1]).toEqual(found[0]);
  });

/** Two reports of the middle run that name other runs above: only one of
 * them holds what is below. The first report in the order of the reads
 * decides. */
const disagreeing = [
  sent("middle", {
    ...PROPOSAL,
    completedAtMs: DAY_ONE + 2 * HOUR,
    runEvidence: runOf("middle", { parentRunId: "holding" }),
  }),
  sent("middle", {
    completedAtMs: DAY_ONE + 2 * HOUR,
    runEvidence: runOf("middle", { parentRunId: "plain" }),
  }),
];
const aboveBoth = (claims: boolean, atMs = DAY_ONE + HOUR): Sent[] =>
  ["holding", "plain"].map((run) =>
    sent(run, {
      completedAtMs: atMs,
      runEvidence: runOf(run, {
        includesChildren: run === "holding",
        ...(claims ? { charges: [claimOf(run, { occurredAtMs: atMs })] } : {}),
      }),
      ...TOKENS,
    }),
  );

test("a claim and the tokens below two reports that name other runs above count the same in either stored order", async () => {
  const claimed = (middle: readonly Sent[]) => [
    ...aboveBoth(true),
    ...middle,
    sent("bottom", {
      completedAtMs: DAY_ONE + 3 * HOUR,
      runEvidence: runOf("bottom", {
        parentRunId: "middle",
        charges: [claimOf("bottom", { occurredAtMs: DAY_ONE + 3 * HOUR })],
      }),
      ...TOKENS,
    }),
  ];
  // A day counted again reads the runs above its claims ahead, all at once.
  for (const late of [false, true]) {
    const first = await totalsOf(claimed(disagreeing), { late });
    // The late report has tokens of its own.
    expect(inputTokens(first)).toEqual([late ? 300 : 200]);
    expect(
      await totalsOf(claimed([...disagreeing].reverse()), { late }),
    ).toEqual(first);
  }
});

test("the run above a run whose reports were trimmed is the same in either stored order", async () => {
  const reports = [
    ...aboveBoth(false),
    sent("bottom", {
      completedAtMs: DAY_ONE + 3 * HOUR,
      runEvidence: runOf("bottom", { parentRunId: "middle" }),
      ...TOKENS,
    }),
  ];
  // What is left of the two trimmed reports of the middle run, which name
  // other runs above.
  const trimmed = (reversed: boolean) => (f: Fixture) => {
    const insert = f.db.query(
      `INSERT INTO trimmed_evidence(p,source,event_id,revision,kind,boundary,digest,counted_ms,disputed,lineage)
        VALUES ('work','["host","h"]',?,1,'run','[]','d',?,0,?)`,
    );
    const rows = [
      ["proposal", "holding"],
      ["terminal", "plain"],
    ].map(([kind, parent]) => [
      JSON.stringify(["result", "middle", 1, kind]),
      DAY_ONE + 2 * HOUR,
      JSON.stringify({ run: "middle", parent }),
    ]);
    for (const row of reversed ? rows.reverse() : rows)
      insert.run(...(row as [string, number, string]));
  };
  const first = await totalsOf(reports, { before: trimmed(false) });
  expect(inputTokens(first)).toEqual([200]);
  expect(await totalsOf(reports, { before: trimmed(true) })).toEqual(first);
});

/** The input tokens of a run below, reported beside two runs above long after
 * the middle run, whose terminal report has a charge. Its proposal names the
 * one of them, its terminal report the other. */
async function belowClaimant(
  proposed: "holding" | "plain",
  days: { readonly proposal: number; readonly terminal: number },
) {
  using f = recoveryFixture();
  const m = await started(
    f,
    [],
    ["holding", "plain", "middle", "bottom"].map(workOf),
  );
  using _hub = m.hub;
  const reported = async ({ work, report }: Sent) =>
    assert((await m.report(work, report)).ok, "expected the report");
  const at = (kind: keyof typeof days) => DAY_ONE + days[kind] * DAY + HOUR;
  const middle = {
    proposal: sent("middle", {
      ...PROPOSAL,
      completedAtMs: at("proposal"),
      runEvidence: runOf("middle", { parentRunId: proposed }),
    }),
    terminal: sent("middle", {
      completedAtMs: at("terminal"),
      runEvidence: runOf("middle", {
        parentRunId: proposed === "holding" ? "plain" : "holding",
        charges: [claimOf("middle", { occurredAtMs: at("terminal") })],
      }),
    }),
  };
  m.clock.ms = DAY_ONE + 37 * DAY;
  // The earlier one arrives first, and is trimmed first.
  const kinds = ["proposal", "terminal"] as const;
  for (const kind of kinds.toSorted((a, b) => days[a] - days[b]))
    await reported(middle[kind]);
  await m.settle();
  const left = f.db
    .query<{ kind: string }, []>(
      "SELECT kind FROM trimmed_evidence WHERE p='work' ORDER BY kind",
    )
    .all()
    .map(({ kind }) => kind);
  m.clock.ms += 5 * HOUR;
  const below = sent("bottom", {
    completedAtMs: m.clock.ms - HOUR,
    runEvidence: runOf("bottom", { parentRunId: "middle" }),
    ...TOKENS,
  });
  for (const each of [...aboveBoth(false, m.clock.ms - HOUR), below])
    await reported(each);
  m.clock.ms += 2 * DAY;
  await m.settle();
  return { left, input: inputTokens(runTotals(f)) };
}

for (const [proposed, input] of [
  ["holding", 200],
  ["plain", 300],
] as const)
  for (const [earlier, days] of [
    ["proposal", { proposal: 0, terminal: 1 }],
    ["terminal", { proposal: 1, terminal: 0 }],
  ] as const)
    test(`the proposal that names the ${proposed} run above decides, not what is left of a claim, with the ${earlier} report trimmed first`, async () => {
      expect(await belowClaimant(proposed, days)).toEqual({
        left: ["claim", "run", "run"],
        input: [input],
      });
      // The same while the reports of the middle run are stored.
      const recent = {
        proposal: days.proposal + 34,
        terminal: days.terminal + 34,
      };
      expect(await belowClaimant(proposed, recent)).toEqual({
        left: [],
        input: [input],
      });
    });

test("the report that counts an attempt is the same in either stored order", async () => {
  const counted = [];
  for (const reversed of [false, true]) {
    using f = recoveryFixture();
    const work = workOf("twice");
    const m = await started(f, [
      sent("twice", {
        completedAtMs: DAY_ONE + HOUR,
        runEvidence: runOf("twice"),
        ...TOKENS,
      }),
    ]);
    using _hub = m.hub;
    // The terminal report of one attempt from two sources, with other tokens.
    const [stored] = f.db
      .query<Record<string, unknown>, [string]>(
        "SELECT * FROM observation WHERE p='work' AND run_id=?",
      )
      .all("twice");
    assert(stored, "expected the report");
    const [line] = f.db
      .query<Record<string, unknown>, []>("SELECT * FROM token_line")
      .all();
    assert(line, "expected its tokens");
    const copy = (
      table: string,
      row: Record<string, unknown>,
      source: string,
    ) => {
      // PostgreSQL shows the row number of SQLite as a column of its own.
      const columns = Object.keys(row).filter((column) => column !== "rowid");
      f.db
        .query(
          `INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        )
        .run(
          ...(columns.map((column) =>
            column === "source"
              ? source
              : column === "input_tokens" && source.endsWith('"b"]')
                ? 7
                : row[column],
          ) as never[]),
        );
    };
    const sources = ['["host","a"]', '["host","b"]'];
    for (const source of reversed ? sources.reverse() : sources) {
      copy("observation", stored, source);
      copy("token_line", line, source);
    }
    f.db
      .query(
        "DELETE FROM observation WHERE p='work' AND source=? AND event_id=?",
      )
      .run(stored.source as string, stored.event_id as string);
    const found = countingReport(drizzle(f.db), work.workId, 1);
    counted.push({
      source: found?.report.source,
      input: found?.lines.map(({ inputTokens }) => inputTokens),
    });
  }
  expect(counted[1]).toEqual(counted[0]);
});

test("what is left of a claim of a run named like a report goes with its day", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const charge = (run: string) =>
    JSON.stringify(["charge", "engine", "bill", "shared", run]);
  const source = '["host","claims"]';
  f.db
    .query(
      `INSERT INTO trimmed_evidence(p,source,event_id,revision,kind,boundary,digest,counted_ms,disputed,lineage)
      VALUES ('work',?,?,1,'claim','[]','d',?,0,'{"run":"proposal"}')`,
    )
    .run(source, charge("proposal"), DAY_ONE + HOUR);
  m.clock.ms = DAY_ONE + 402 * DAY;
  // A claim of the same charge by a run named "terminal", stored now.
  f.db
    .query(
      `INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,run_id,details)
      VALUES ('work',?,?,1,'claims',NULL,?,'complete','terminal','{"version":1}')`,
    )
    .run(source, charge("terminal"), m.clock.ms);
  await m.settle();
  expect(
    f.db
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM trimmed_evidence WHERE event_id=?",
      )
      .get(charge("proposal"))?.n,
  ).toBe(0);
});

test.skipIf(onPostgres)(
  "the reports of a run are found by an index, not by a walk through all work",
  () => {
    using f = recoveryFixture();
    const db = drizzle(f.db);
    const plans: string[] = [];
    const explained = {
      all<T>(query: SQL) {
        const { sql, params } = new SQLiteSyncDialect().sqlToQuery(query);
        const plan = f.db.query<{ detail: string }, never[]>(
          `EXPLAIN QUERY PLAN ${sql}`,
        );
        plans.push(
          ...plan.all(...(params as never[])).map(({ detail }) => detail),
        );
        return db.all<T>(query);
      },
      run: db.run.bind(db),
    };
    const row: Evidence = {
      ...{ kind: "run", partition: "work", source: "host", eventId: "report" },
      ...{ revision: 1, binding: "work", occurredAtMs: 1, observedAtMs: 1 },
      ...{ coverage: "complete", workId: "work", attempt: 1, generation: 1 },
      ...{ hostId: null, runId: "run", parentRunId: "above", boundary: null },
      ...{ externalActorId: null, principalId: null },
      details: { charge: { provider: "p", accountId: "a", chargeId: "c" } },
    };
    // One after the other, then the runs above read ahead.
    samplesOf(explained, row, () => [], relativesOf(explained));
    relativesOf(explained).readAhead([row]);
    countingReport(explained, "work", 1);
    expect(plans.join()).toContain("trimmed_run");
    expect(plans.filter((step) => step.endsWith("(p=?)"))).toEqual([]);
  },
);
