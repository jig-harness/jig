// Attempts whose two reports lie on two old days, with more old evidence
// between them than one portion takes, and the totals that the Hub stores.
import { strict as assert } from "node:assert";
import {
  DAY,
  DAY_ONE,
  type Delivery,
  deliveryOf,
  digest,
  HOUR,
  lineOf,
  type MeasuredHub,
  runOf,
  usageOf,
} from "./hub-measurement-fixture.ts";
import type { Fixture } from "./hub-storage-recovery-fixture.ts";

export type Report = NonNullable<Parameters<MeasuredHub["report"]>[1]>;

export const DAY_TWO = DAY_ONE + DAY;
/** Other work in the repository of the attempt with two reports. */
export const GAMMA = deliveryOf("gamma", "repository", "c");
export const PROPOSAL = { resultKind: "proposal" } as const satisfies Report;
export const RUN = { runEvidence: runOf("run") };
/** Every part that only one of two reports counts. */
export const FIGURES = {
  usage: usageOf(lineOf()),
  executionMeta: {
    procedure: "implement",
    model: "model-a",
    exitCode: 0,
    durationMs: 5_000,
    appliedContextBundles: [],
  },
  learningSignals: [
    {
      signalId: "signal",
      category: "gate",
      targetRef: "packages/hub",
      summaryDigest: digest("6"),
    },
  ],
} satisfies Report;

export interface Case {
  readonly work: Delivery;
  readonly older: Report;
  readonly newer: Report;
  /** Another report of the attempt, sent after those two. */
  readonly last?: Report;
}
export const took = (durationMs: number) => ({
  executionMeta: { ...FIGURES.executionMeta, durationMs },
});
/** Which of the two reports is older, and which of them states figures: none,
 * both or one. Each is an attempt of its own, and all of them share a store. */
export const ORDERS = [
  [PROPOSAL, {}],
  [{}, PROPOSAL],
] as const;
const STATED = [
  [{}, {}],
  [FIGURES, FIGURES],
  [FIGURES, {}],
  [{}, FIGURES],
] as const;
export const caseOf = (
  name: string,
  older: Report,
  newer: Report,
  repository = "repository",
): Case => ({
  work: {
    ...deliveryOf(name, repository, "d"),
    leaseId: Buffer.from(name.padEnd(16)).toString("hex"),
  },
  older: { ...RUN, ...older },
  newer: { ...RUN, ...newer },
});
export const CASES = [
  ...ORDERS.flatMap(([first, second], order) =>
    STATED.map(([older, newer], stated) =>
      caseOf(
        `case-${order}-${stated}`,
        { ...first, ...older },
        { ...second, ...newer },
      ),
    ),
  ),
  // The only proposal says how long the attempt took, also for another run.
  caseOf(
    "duration",
    { ...PROPOSAL, ...took(5_000), runEvidence: runOf("first") },
    {},
  ),
];

/** More old facts than one portion takes, between the two reports. */
export const FILLER = 45;
export function fill(f: Fixture, count = FILLER, fromMs = DAY_ONE + 2 * HOUR) {
  const insert = f.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES ('work','["host","filler"]',?,1,'filler',NULL,?,'complete','{"version":1}')`);
  f.db.transaction(() => {
    for (let check = 0; check < count; check++)
      insert.run(`["check",${fromMs + check}]`, fromMs + check);
  })();
}

export interface RunTotalRow {
  readonly period: string;
  readonly binding: string;
  readonly measure: string;
  readonly dimensions: string;
  readonly stats: string;
  readonly withdrawn: 0 | 1;
}

/** Every stored total of the runs, in days and months. */
export const runTotals = (f: Fixture) =>
  f.db
    .query<RunTotalRow, []>(
      `SELECT resolution||' '||start_ms||' '||definition AS period,binding,measure,dimensions,stats,
          withdrawn_ms IS NOT NULL AS withdrawn FROM period_summary WHERE p='work'
        ORDER BY resolution,start_ms,binding,measure,dimensions`,
    )
    .all();

export const reportsLeft = (f: Fixture, cases: readonly Case[]) =>
  f.db
    .query<{ work_id: string }, []>(
      "SELECT work_id FROM observation WHERE p='work' AND work_id IS NOT NULL",
    )
    .all()
    .filter(({ work_id }) => cases.some(({ work }) => work.workId === work_id))
    .length;

/** A report that reaches the Hub weeks after its day. */
export interface Late {
  readonly work: Delivery;
  readonly report: Report;
}

export async function startCases(m: MeasuredHub, cases: readonly Case[]) {
  for (const work of [GAMMA, ...cases.map((each) => each.work)]) {
    await m.readIssue(work);
    await m.startAttempt(work, 1, [work.issue]);
  }
  for (const { work, older, newer, last } of cases) {
    assert(
      (await m.report(work, { completedAtMs: DAY_ONE + HOUR, ...older })).ok,
      `expected older report for ${work.workId}`,
    );
    assert(
      (await m.report(work, { completedAtMs: DAY_TWO + HOUR, ...newer })).ok,
      `expected newer report for ${work.workId}`,
    );
    if (last) {
      assert(
        (await m.report(work, { completedAtMs: DAY_TWO + HOUR, ...last })).ok,
        `expected last report for ${work.workId}`,
      );
    }
  }
}

/** Upper bound on upkeep calls before diagnosing a stalled watermark. */
const MAX_TRIM_STEPS = 500;

/** Store the days and the month, up to the first portion of old evidence. */
export async function untilTrimming(
  f: Fixture,
  m: MeasuredHub,
  days = 40,
  maxSteps = MAX_TRIM_STEPS,
) {
  m.clock.ms = DAY_ONE + 20 * DAY;
  await m.settle();
  m.clock.ms = DAY_ONE + days * DAY;
  let lastDayMs = 0;
  let lastMonthMs = 0;
  for (let step = 0; step < maxSteps; step++) {
    const { day_ms, month_ms } = f.db
      .query<{ day_ms: number; month_ms: number }, []>(
        "SELECT day_ms,month_ms FROM measurement_progress WHERE p='work'",
      )
      .get() ?? { day_ms: 0, month_ms: 0 };
    lastDayMs = day_ms;
    lastMonthMs = month_ms;
    if (day_ms >= m.clock.ms && month_ms > DAY_TWO) return;
    assert((await m.hub.maintainMeasurements("work")).ok);
  }
  assert.fail(
    `measurement watermark stalled after ${maxSteps} steps: day_ms=${lastDayMs} (want >= ${m.clock.ms}), month_ms=${lastMonthMs} (want > ${DAY_TWO})`,
  );
}
