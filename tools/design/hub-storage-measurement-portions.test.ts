// Old evidence goes in portions. An attempt whose two reports lie on two old
// days can lose one of them in one portion and the other in a later one. A late
// report between the two counts the day of the second again, and must find the
// same totals as if nothing had been removed.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  ALPHA,
  BETA,
  DAY,
  DAY_ONE,
  type Delivery,
  deliveryOf,
  digest,
  HOUR,
  helpersOf,
  lineOf,
  type MeasuredHub,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import {
  type Fixture,
  open,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

type Report = NonNullable<Parameters<MeasuredHub["report"]>[1]>;

const DAY_TWO = DAY_ONE + DAY;
/** Other work in the repository of the attempt with two reports. */
const GAMMA = deliveryOf("gamma", "repository", "c");
const PROPOSAL = { resultKind: "proposal" } as object;
const RUN = { runEvidence: runOf("run") };
/** Every part that only one of two reports counts. */
const FIGURES = {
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

interface Case {
  readonly older: Report;
  readonly newer: Report;
}
const ORDERS: readonly (readonly [string, object, object])[] = [
  ["a proposal and its last report", PROPOSAL, {}],
  ["a last report and a proposal that ended later", {}, PROPOSAL],
];
const STATED: readonly (readonly [string, Report, Report])[] = [
  ["without figures", {}, {}],
  ["with figures in both", FIGURES, FIGURES],
  ["with figures in the older one", FIGURES, {}],
  ["with figures in the newer one", {}, FIGURES],
];

/** More old facts than one portion takes, between the two reports. */
const FILLER = 45;
function fill(f: Fixture) {
  const insert = f.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES ('work','["host","filler"]',?,1,'filler',NULL,?,'complete','{"version":1}')`);
  f.db.transaction(() => {
    for (let check = 0; check < FILLER; check++)
      insert.run(`["check",${check}]`, DAY_ONE + 2 * HOUR + check);
  })();
}

/** Every stored total of the runs, in days and months. */
const runTotals = (f: Fixture) =>
  f.db
    .query<Record<"period" | "binding" | "measure" | "stats", string>, []>(
      `SELECT resolution||' '||start_ms||' '||definition AS period,binding,measure,dimensions,stats,
          withdrawn_ms IS NOT NULL AS withdrawn FROM period_summary WHERE p='work'
        ORDER BY resolution,start_ms,binding,measure,dimensions`,
    )
    .all();

const reportsLeft = (f: Fixture) =>
  f.db
    .query<{ n: number }, []>(
      `SELECT count(*) AS n FROM observation WHERE p='work' AND work_id='alpha'`,
    )
    .get()?.n;

/** The report of other work that reaches the Hub weeks after its day. */
interface Late {
  readonly work: Delivery;
  readonly completedAtMs: number;
  readonly kill?: boolean;
  readonly rest?: Report;
}

/** The totals once all old evidence is gone, when the late report arrives after
 * so many portions, and how many of the attempt's reports were left then. */
async function totalsAfter(
  { older, newer }: Case,
  portions: number,
  { work, completedAtMs, kill = false, rest = {} }: Late,
) {
  using f = recoveryFixture();
  let m: MeasuredHub = await startedHub(f);
  await m.readIssue(GAMMA);
  await m.startAttempt(GAMMA, 1, [GAMMA.issue]);
  await m.report(ALPHA, { completedAtMs: DAY_ONE + HOUR, ...RUN, ...older });
  await m.report(ALPHA, { completedAtMs: DAY_TWO + HOUR, ...RUN, ...newer });
  fill(f);
  m.clock.ms = DAY_ONE + 20 * DAY;
  await m.settle();
  // The two months are stored, and the evidence of both days has had its time.
  m.clock.ms = DAY_ONE + 40 * DAY;
  for (;;) {
    const { day_ms, month_ms } = f.db
      .query<{ day_ms: number; month_ms: number }, []>(
        "SELECT day_ms,month_ms FROM measurement_progress WHERE p='work'",
      )
      .get() ?? { day_ms: 0, month_ms: 0 };
    if (day_ms >= DAY_ONE + 40 * DAY && month_ms > DAY_TWO) break;
    assert((await m.hub.maintainMeasurements("work")).ok);
  }
  expect(reportsLeft(f)).toBe(2);
  for (let portion = 0; portion < portions; portion++)
    assert((await m.hub.maintainMeasurements("work")).ok);
  const left = reportsLeft(f);
  if (kill) {
    const { fence } = m.hub;
    await m.hub.stop();
    const { clock } = m;
    m = helpersOf(
      await open(f, { expectedFence: fence, now: () => clock.ms }),
      clock,
    );
  }
  using _hub = m.hub;
  const late = await m.report(work, {
    completedAtMs,
    runEvidence: runOf("late"),
    ...rest,
  });
  assert(late.ok, "expected the late report");
  await m.settle();
  expect(reportsLeft(f)).toBe(0);
  return { left, totals: runTotals(f) };
}

const PORTIONS = [1, 2, 3];

for (const [order, first, second] of ORDERS)
  for (const [stated, older, newer] of STATED)
    for (const [day, startMs] of Object.entries({ DAY_ONE, DAY_TWO }))
      test(`${order}, ${stated}, count once whichever portion a late report of ${day} follows`, async () => {
        const reports = {
          older: { ...first, ...older },
          newer: { ...second, ...newer },
        };
        const late = { work: BETA, completedAtMs: startMs + HOUR };
        const whole = await totalsAfter(reports, 0, late);
        const left: unknown[] = [];
        for (const portions of PORTIONS) {
          const found = await totalsAfter(reports, portions, late);
          left.push(found.left);
          expect(found.totals).toEqual(whole.totals);
        }
        // One report was gone and the other was not, in at least one of them.
        expect(left).toContain(1);
        expect(left).toContain(0);
      });

for (const [order, first, second] of ORDERS)
  test(`${order} count once for a late report of their own repository, also after a kill`, async () => {
    const reports = {
      older: { ...first, ...FIGURES },
      newer: { ...second, ...FIGURES },
    };
    const late = { work: GAMMA, completedAtMs: DAY_TWO + HOUR };
    const whole = await totalsAfter(reports, 0, late);
    const { left, totals } = await totalsAfter(reports, 1, late);
    expect(left).toBe(1);
    expect(totals).toEqual(whole.totals);
    // No portion runs between the stop and the late report.
    const killed = await totalsAfter(reports, 1, { ...late, kill: true });
    expect(killed).toEqual({ left, totals });
    // The evidence of the day is gone, so its total can only be taken back.
    const gone = await totalsAfter(reports, 3, late);
    expect(gone.left).toBe(0);
    expect(gone.totals).not.toEqual(whole.totals);
  });

test("a trimmed proposal still says how long the run of its last report took", async () => {
  const took = (durationMs: number) => ({
    executionMeta: { ...FIGURES.executionMeta, durationMs },
  });
  const reports = {
    // The only proposal speaks for the attempt, also under another run.
    older: { ...PROPOSAL, ...took(5_000), runEvidence: runOf("first") },
    newer: {},
  };
  const late = {
    work: GAMMA,
    completedAtMs: DAY_TWO + HOUR,
    rest: took(9_000),
  };
  const whole = await totalsAfter(reports, 0, late);
  const { left, totals } = await totalsAfter(reports, 1, late);
  expect(left).toBe(1);
  expect(totals).toEqual(whole.totals);
});

test("a report that contradicts the one left counts on its own", async () => {
  const { left, totals } = await totalsAfter(
    { older: FIGURES, newer: { ...PROPOSAL, ...FIGURES } },
    1,
    {
      work: ALPHA,
      completedAtMs: DAY_TWO + HOUR,
      rest: { ...PROPOSAL, ...RUN, usage: usageOf(lineOf({ inputTokens: 7 })) },
    },
  );
  expect(left).toBe(1);
  const tokens = totals.filter(
    ({ period, measure }) =>
      period.startsWith("day") && measure === "input-tokens",
  );
  // What the last report counted is taken back, and two statements that
  // disagree leave the figure of the proposal unknown.
  expect(tokens).toMatchObject([
    { period: `day ${DAY_ONE} run/1`, withdrawn: 1 },
    { period: `day ${DAY_TWO} run/1`, withdrawn: 0 },
  ]);
  expect(JSON.parse(tokens[1]?.stats ?? "{}")).toMatchObject({
    count: 0,
    missing: 1,
  });
});
