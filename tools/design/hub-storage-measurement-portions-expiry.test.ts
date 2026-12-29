// Old evidence goes in portions, and the day of an attempt's first report can
// expire while a newer report is still there. A late report must then find the
// same totals as if nothing had been removed.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  BETA,
  DAY,
  DAY_ONE,
  type Delivery,
  HOUR,
  lineOf,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import {
  type Case,
  DAY_TWO,
  FIGURES,
  GAMMA,
  type Late,
  ORDERS,
  PROPOSAL,
  RUN,
  type Report,
  caseOf,
  fill,
  reportsLeft,
  runTotals,
  startCases,
  took,
  untilTrimming,
} from "./hub-measurement-portions-fixture.ts";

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
    const cut = await totalsAroundExpiry([both], late, around);
    expect(cut).toEqual({
      ...whole,
      left: 1,
    });
    const countedTokens = cut.totals
      .filter(
        ({ period, binding, measure }) =>
          period === `day ${DAY_TWO} run/1` &&
          binding === '["repository"]' &&
          measure === "input-tokens",
      )
      .map(({ stats }) => JSON.parse(stats) as { count: number; total: number })
      .filter(({ count }) => count > 0);
    expect(countedTokens).toMatchObject([{ count: 1, total: 100 }]);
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
    const otherTokens = dayTwo(cut)
      .filter(({ measure }) => measure === "input-tokens")
      .map(
        ({ stats }) => JSON.parse(stats) as { count: number; total: number },
      );
    expect(otherTokens).toMatchObject([{ count: 1, total: 100 }]);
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
  const cut = await totalsAroundExpiry([both], late);
  expect(cut).toEqual({ ...whole, left: 1 });
  const contradicted = cut.totals
    .filter(
      ({ period, binding, measure }) =>
        period === `day ${DAY_TWO} run/1` &&
        binding === '["repository"]' &&
        measure === "input-tokens",
    )
    .map(
      ({ stats }) =>
        JSON.parse(stats) as { count: number; missing: number; total: number },
    );
  expect(contradicted).toMatchObject([{ count: 0, missing: 1, total: 0 }]);
});
