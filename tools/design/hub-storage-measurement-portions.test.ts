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
import {
  CASES,
  type Case,
  DAY_TWO,
  FIGURES,
  FILLER,
  GAMMA,
  type Late,
  PROPOSAL,
  RUN,
  caseOf,
  fill,
  reportsLeft,
  runTotals,
  startCases,
  took,
  untilTrimming,
} from "./hub-measurement-portions-fixture.ts";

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
  assert(
    (await m.report(both.work, { completedAtMs: DAY_ONE + HOUR, ...RUN })).ok,
    "expected replacement report",
  );
  expect(reportsLeft(f, [both])).toBe(2);
  assert((await m.hub.maintainMeasurements("work")).ok);
  expect(reportsLeft(f, [both])).toBe(1);
  assert(
    (
      await m.report(GAMMA, {
        completedAtMs: DAY_TWO + HOUR,
        usage: usageOf(lineOf()),
      })
    ).ok,
    "expected GAMMA report",
  );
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
  assert(
    (
      await m.report(GAMMA, {
        completedAtMs: DAY_ONE + 390 * DAY,
        runEvidence: runOf("below", { parentRunId: "run" }),
      })
    ).ok,
    "expected keeper report",
  );
  m.clock.ms = DAY_ONE + 401 * DAY;
  await m.settle();
  expect(reportsLeft(f, cases)).toBe(2);
  const ofCases = () =>
    runTotals(f).filter(({ binding }) => binding === '["repository"]');
  const before = ofCases();
  assert(
    (await m.report(BETA, { completedAtMs: DAY_TWO + HOUR })).ok,
    "expected BETA report",
  );
  expect(ofCases()).toEqual(before);
});
