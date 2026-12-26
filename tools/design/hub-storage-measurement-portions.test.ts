// Old evidence goes in portions. An attempt whose two reports lie on two old
// days can lose one of them in one portion and the other in a later one. A late
// report between the two counts the day of the second again, and must find the
// same totals as if nothing had been removed.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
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
  readonly work: Delivery;
  readonly older: Report;
  readonly newer: Report;
  /** Another report of the attempt, sent after those two. */
  readonly last?: Report;
}
const took = (durationMs: number) => ({
  executionMeta: { ...FIGURES.executionMeta, durationMs },
});
/** Which of the two reports is older, and which of them states figures: none,
 * both or one. Each is an attempt of its own, and all of them share a store. */
const ORDERS = [
  [PROPOSAL, {}],
  [{}, PROPOSAL],
] as const;
const STATED = [
  [{}, {}],
  [FIGURES, FIGURES],
  [FIGURES, {}],
  [{}, FIGURES],
] as const;
const caseOf = (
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
const CASES = [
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
const FILLER = 45;
function fill(f: Fixture, count = FILLER, fromMs = DAY_ONE + 2 * HOUR) {
  const insert = f.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES ('work','["host","filler"]',?,1,'filler',NULL,?,'complete','{"version":1}')`);
  f.db.transaction(() => {
    for (let check = 0; check < count; check++)
      insert.run(`["check",${fromMs + check}]`, fromMs + check);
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

const reportsLeft = (f: Fixture, cases: readonly Case[]) =>
  f.db
    .query<{ work_id: string }, []>(
      "SELECT work_id FROM observation WHERE p='work' AND work_id IS NOT NULL",
    )
    .all()
    .filter(({ work_id }) => cases.some(({ work }) => work.workId === work_id))
    .length;

/** A report that reaches the Hub weeks after its day. */
interface Late {
  readonly work: Delivery;
  readonly report: Report;
}

async function startCases(m: MeasuredHub, cases: readonly Case[]) {
  for (const work of [GAMMA, ...cases.map((each) => each.work)]) {
    await m.readIssue(work);
    await m.startAttempt(work, 1, [work.issue]);
  }
  for (const { work, older, newer, last } of cases) {
    await m.report(work, { completedAtMs: DAY_ONE + HOUR, ...older });
    await m.report(work, { completedAtMs: DAY_TWO + HOUR, ...newer });
    if (last) await m.report(work, { completedAtMs: DAY_TWO + HOUR, ...last });
  }
}

/** Store the days and the month, up to the first portion of old evidence. */
async function untilTrimming(f: Fixture, m: MeasuredHub, days = 40) {
  m.clock.ms = DAY_ONE + 20 * DAY;
  await m.settle();
  m.clock.ms = DAY_ONE + days * DAY;
  for (;;) {
    const { day_ms, month_ms } = f.db
      .query<{ day_ms: number; month_ms: number }, []>(
        "SELECT day_ms,month_ms FROM measurement_progress WHERE p='work'",
      )
      .get() ?? { day_ms: 0, month_ms: 0 };
    if (day_ms >= m.clock.ms && month_ms > DAY_TWO) return;
    assert((await m.hub.maintainMeasurements("work")).ok);
  }
}

async function reopened(f: Fixture, { hub, clock }: MeasuredHub) {
  const { fence } = hub;
  await hub.stop();
  return helpersOf(
    await open(f, { expectedFence: fence, now: () => clock.ms }),
    clock,
  );
}

/** The totals once all old evidence is gone, when the late reports arrive after
 * so many portions, and how many of the older ones' reports were left then. */
async function totalsAfter(
  cases: readonly Case[],
  portions: number,
  late: readonly Late[],
  { isStopped = false, days = 40 } = {},
) {
  using f = recoveryFixture();
  const started = await startedHub(f);
  await startCases(started, cases);
  fill(f);
  await untilTrimming(f, started, days);
  expect(reportsLeft(f, cases)).toBeGreaterThanOrEqual(2 * cases.length);
  for (let portion = 0; portion < portions; portion++)
    assert((await started.hub.maintainMeasurements("work")).ok);
  const left = reportsLeft(f, cases);
  const m = isStopped ? await reopened(f, started) : started;
  using _hub = m.hub;
  for (const { work, report } of late)
    assert((await m.report(work, report)).ok, "expected the late report");
  await m.settle();
  expect(reportsLeft(f, cases)).toBe(0);
  return { left, totals: runTotals(f) };
}

test("a run counts once whichever portion a late report of its days follows", async () => {
  const late = [
    { work: BETA, report: { completedAtMs: DAY_ONE + HOUR } },
    {
      work: BETA,
      report: { ...PROPOSAL, completedAtMs: DAY_TWO + HOUR },
    },
  ];
  const whole = await totalsAfter(CASES, 0, late);
  // The first portion takes the older reports, and the second one the others.
  for (const [portions, left] of [
    [1, CASES.length],
    [2, 0],
  ] as const)
    expect(await totalsAfter(CASES, portions, late)).toEqual({
      ...whole,
      left,
    });
});

test("a run counts once for a late report of its own repository after a stop", async () => {
  const late = [
    {
      work: GAMMA,
      report: { completedAtMs: DAY_TWO + HOUR, ...took(9_000) },
    },
  ];
  const whole = await totalsAfter(CASES, 0, late);
  expect(await totalsAfter(CASES, 1, late, { isStopped: true })).toEqual({
    ...whole,
    left: CASES.length,
  });
});

test("a report that contradicts the one left counts on its own", async () => {
  const both = caseOf("both", FIGURES, { ...PROPOSAL, ...FIGURES });
  const { left, totals } = await totalsAfter([both], 1, [
    {
      work: both.work,
      report: {
        ...PROPOSAL,
        ...RUN,
        completedAtMs: DAY_TWO + HOUR,
        usage: usageOf(lineOf({ inputTokens: 7 })),
      },
    },
  ]);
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

/** What the attempts of the first repository add to a measure of day two. */
const onDayTwo = (f: Fixture, name: string) =>
  runTotals(f)
    .filter(
      ({ period, binding, measure }) =>
        period === `day ${DAY_TWO} run/1` &&
        binding === '["repository"]' &&
        measure === name,
    )
    .map(({ stats }) => JSON.parse(stats) as { count: number; total: number })
    .filter(({ count }) => count > 0);

test("of two trimmed statements of one report only the newer one counts", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const both = caseOf("both", FIGURES, { ...PROPOSAL, ...FIGURES });
  await startCases(m, [both]);
  fill(f, 2 * FILLER);
  await untilTrimming(f, m);
  assert((await m.hub.maintainMeasurements("work")).ok);
  // The last report was trimmed. Now it states no figures, so those of the
  // proposal count, and it is trimmed again before the proposal is.
  await m.report(both.work, { completedAtMs: DAY_ONE + HOUR, ...RUN });
  expect(reportsLeft(f, [both])).toBe(2);
  assert((await m.hub.maintainMeasurements("work")).ok);
  expect(reportsLeft(f, [both])).toBe(1);
  await m.report(GAMMA, {
    completedAtMs: DAY_TWO + HOUR,
    usage: usageOf(lineOf()),
  });
  expect(onDayTwo(f, "input-tokens")).toMatchObject([{ count: 2, total: 200 }]);
});

test("of two proposals for other runs neither gives its time once one is trimmed", async () => {
  const proposed = (name: string) => ({
    ...PROPOSAL,
    ...took(5_000),
    runEvidence: runOf(name),
  });
  const cases = [
    { ...caseOf("two", proposed("first"), proposed("second")), last: RUN },
  ];
  const report = { completedAtMs: DAY_TWO + HOUR, ...took(9_000) };
  const late = [{ work: GAMMA, report }];
  // On the last day of the second one, the day of the first is not kept.
  for (const [days, portions] of [
    [40, 1],
    [401, 2],
  ] as const) {
    const whole = await totalsAfter(cases, 0, late, { days });
    const found = await totalsAfter(cases, portions, late, { days });
    expect(found).toEqual({ ...whole, left: 2 });
  }
});

test("a run counts once when the day of its first report is no longer kept", async () => {
  const cases = [caseOf("both", FIGURES, { ...PROPOSAL, ...FIGURES })];
  const report = { completedAtMs: DAY_TWO + HOUR, usage: usageOf(lineOf()) };
  const late = [{ work: GAMMA, report }];
  const days = 401;
  const whole = await totalsAfter(cases, 0, late, { days });
  expect(await totalsAfter(cases, 2, late, { days })).toEqual({
    ...whole,
    left: 1,
  });
});

test("what a report counted for another one is known for as long as that one is", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  // The older report counts the figures of each, once as either kind.
  const cases = [
    caseOf("last", FIGURES, { ...PROPOSAL, ...FIGURES }),
    caseOf("proposal", { ...PROPOSAL, ...FIGURES }, {}),
  ];
  await startCases(m, cases);
  fill(f);
  await untilTrimming(f, m);
  assert((await m.hub.maintainMeasurements("work")).ok);
  expect(reportsLeft(f, cases)).toBe(2);
  // A run below this one keeps the newer reports, whose day outlives the other.
  await m.report(GAMMA, {
    completedAtMs: DAY_ONE + 390 * DAY,
    runEvidence: runOf("below", { parentRunId: "run" }),
  });
  m.clock.ms = DAY_ONE + 401 * DAY;
  await m.settle();
  expect(reportsLeft(f, cases)).toBe(2);
  const ofCases = () =>
    runTotals(f).filter(({ binding }) => binding === '["repository"]');
  const before = ofCases();
  await m.report(BETA, { completedAtMs: DAY_TWO + HOUR });
  expect(ofCases()).toEqual(before);
});

/** The totals after a late report, with or without portions before it that take
 * all of day one and some of day two, but not the newer report. */
async function totalsAroundExpiry(
  cases: readonly Case[],
  late: Late,
  { days = 401, isCut = true, keeper }: Around = {},
) {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  await startCases(m, cases);
  fill(f);
  fill(f, 200, DAY_TWO + 2 * HOUR);
  await untilTrimming(f, m, days);
  for (let portion = 0; isCut && portion < 3; portion++)
    assert((await m.hub.maintainMeasurements("work")).ok);
  if (keeper) {
    assert((await m.report(keeper.work, keeper.report)).ok);
    if (isCut) await m.settle();
    m.clock.ms += DAY;
    if (isCut) await m.settle();
  }
  const left = reportsLeft(f, cases);
  assert((await m.report(late.work, late.report)).ok);
  await m.settle();
  return { left, totals: runTotals(f) };
}

interface Around {
  readonly days?: number;
  readonly isCut?: boolean;
  /** Recent evidence that the newer report has to stay for, while the day of
   * the first one expires. */
  readonly keeper?: Late;
}
const keptBy = (work: Delivery, report: Report) => ({
  days: 400,
  keeper: {
    work,
    report: { completedAtMs: DAY_ONE + 390 * DAY, ...report },
  },
});
const below = (parentRunId: string) =>
  keptBy(GAMMA, { runEvidence: runOf("below", { parentRunId }) });

const NEWER_AT = { completedAtMs: DAY_TWO + 5 * HOUR };

test("a late report of another run counts once the day of the first one has expired", async () => {
  for (const [[older, newer], around] of [
    [ORDERS[0], {}],
    [ORDERS[1], below("second")],
  ] as const) {
    const both = caseOf(
      "both",
      { ...older, ...took(1_000), runEvidence: runOf("first") },
      { ...newer, ...NEWER_AT, runEvidence: runOf("second") },
    );
    const late = {
      work: both.work,
      report: {
        ...older,
        ...took(7_000),
        completedAtMs: DAY_TWO + 6 * HOUR,
        usage: usageOf(lineOf()),
        runEvidence: runOf("third"),
      },
    };
    const whole = await totalsAroundExpiry([both], late, {
      ...around,
      isCut: false,
    });
    expect(whole.left).toBe(2);
    expect(await totalsAroundExpiry([both], late, around)).toEqual({
      ...whole,
      left: 1,
    });
    // While that day is kept, what is left of the first one contradicts it.
    const { totals } = await totalsAroundExpiry([both], late, { days: 400 });
    const tokens = totals.filter(
      ({ period, measure }) =>
        period === `day ${DAY_TWO} run/1` && measure === "input-tokens",
    );
    expect(tokens.map(({ stats }) => JSON.parse(stats).count)).toEqual([0]);
  }
});

test("a report whose day has expired no longer links the runs around it", async () => {
  const middle = caseOf(
    "middle",
    { runEvidence: runOf("middle", { parentRunId: "top" }) },
    { ...PROPOSAL, ...NEWER_AT, runEvidence: runOf("middle") },
  );
  const top = caseOf(
    "top",
    { ...PROPOSAL, completedAtMs: DAY_ONE + HOUR, runEvidence: runOf("top") },
    {
      ...FIGURES,
      completedAtMs: DAY_TWO + HOUR,
      runEvidence: runOf("top", { includesChildren: true }),
    },
    "other",
  );
  const late = {
    work: BETA,
    report: {
      completedAtMs: DAY_TWO + 2 * DAY,
      usage: usageOf(lineOf()),
      runEvidence: runOf("leaf", { parentRunId: "middle" }),
    },
  };
  const dayTwo = ({ totals }: { totals: ReturnType<typeof runTotals> }) =>
    totals.filter(
      ({ period, binding }) =>
        period === `day ${DAY_TWO} run/1` && binding === '["other"]',
    );
  const again = keptBy(middle.work, {
    ...PROPOSAL,
    runEvidence: runOf("again"),
  });
  for (const around of [{}, again]) {
    const cases = [middle, top];
    const whole = await totalsAroundExpiry(cases, late, {
      ...around,
      isCut: false,
    });
    const cut = await totalsAroundExpiry(cases, late, around);
    expect(cut.left).toBe("keeper" in around ? 2 : 1);
    expect(dayTwo(whole).length).toBeGreaterThan(0);
    expect(dayTwo(cut)).toEqual(dayTwo(whole));
  }
});

test("a contradiction of a report whose day has expired still is one", async () => {
  const both = caseOf("both", FIGURES, {
    ...PROPOSAL,
    ...FIGURES,
    ...NEWER_AT,
  });
  const late = {
    work: both.work,
    report: {
      ...RUN,
      completedAtMs: DAY_TWO + 6 * HOUR,
      usage: usageOf(lineOf({ inputTokens: 7 })),
    },
  };
  const whole = await totalsAroundExpiry([both], late, { isCut: false });
  expect(await totalsAroundExpiry([both], late)).toEqual({ ...whole, left: 1 });
});
