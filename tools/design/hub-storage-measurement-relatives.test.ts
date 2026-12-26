// Old evidence goes in portions. A run whose figures hold those of the runs
// below it, and the claim that stands for its charge, can go in one portion
// while the run below or the other claim goes in a later one. A late report
// between the two counts the day of the second again, and must find the same
// totals as if nothing had been removed. The same evidence also gives the same
// totals, however its rows are stored.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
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
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

type Report = NonNullable<Parameters<MeasuredHub["report"]>[1]>;

const DAY_TWO = DAY_ONE + DAY;
const PROPOSAL = { resultKind: "proposal" } as object;
const TOKENS = { usage: usageOf(lineOf()) };

const workOf = (name: string): Delivery => ({
  ...deliveryOf(name, "repository", "d"),
  leaseId: Buffer.from(name.padEnd(16)).toString("hex"),
});
/** Other work of the repository, whose late report counts day two again. */
const LATE = workOf("late");

interface Sent {
  readonly work: Delivery;
  readonly report: Report;
}
const sent = (name: string, report: Report): Sent => ({
  work: workOf(name),
  report,
});

/** More old facts than one portion takes, after the reports of day one. */
const FILLER = 45;
function fill(f: Fixture) {
  const insert = f.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES ('work','["host","filler"]',?,1,'filler',NULL,?,'complete','{"version":1}')`);
  const fromMs = DAY_ONE + 2 * HOUR;
  f.db.transaction(() => {
    for (let check = 0; check < FILLER; check++)
      insert.run(`["check",${fromMs + check}]`, fromMs + check);
  })();
}

/** Every stored total of the runs and their claims, in days and months. */
const runTotals = (f: Fixture) =>
  f.db
    .query<Record<string, string>, []>(
      `SELECT resolution||' '||start_ms||' '||definition AS period,binding,measure,dimensions,stats,
          withdrawn_ms IS NOT NULL AS withdrawn FROM period_summary WHERE p='work'
        ORDER BY resolution,start_ms,binding,measure,dimensions`,
    )
    .all();

const factsLeft = (f: Fixture) =>
  f.db
    .query<{ n: number }, []>(
      `SELECT count(*) AS n FROM observation WHERE p='work' AND run_id IS NOT NULL`,
    )
    .get()?.n ?? 0;

async function started(f: Fixture, reports: readonly Sent[]) {
  const m = await startedHub(f);
  const works = new Map(
    [LATE, ...reports.map(({ work }) => work)].map((w) => [w.workId, w]),
  );
  for (const work of works.values()) {
    await m.readIssue(work);
    await m.startAttempt(work, 1, [work.issue]);
  }
  for (const { work, report } of reports)
    assert((await m.report(work, report)).ok);
  return m;
}

/** Store the days and the month, up to the first portion of old evidence. */
async function untilTrimming(f: Fixture, m: MeasuredHub) {
  m.clock.ms = DAY_ONE + 20 * DAY;
  await m.settle();
  m.clock.ms = DAY_ONE + 40 * DAY;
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

/** The totals once all old evidence is gone, when a late report of day two
 * arrives after so many portions. */
async function totalsAfter(reports: readonly Sent[], portions: number) {
  using f = recoveryFixture();
  const m = await started(f, reports);
  using _hub = m.hub;
  fill(f);
  await untilTrimming(f, m);
  const before = factsLeft(f);
  expect(before).toBeGreaterThan(0);
  for (let portion = 0; portion < portions; portion++)
    assert((await m.hub.maintainMeasurements("work")).ok);
  assert(
    (await m.report(LATE, { completedAtMs: DAY_TWO + 2 * HOUR, ...TOKENS })).ok,
    "expected the late report",
  );
  await m.settle();
  expect(factsLeft(f)).toBe(0);
  return runTotals(f);
}

const keyOf = ({
  period,
  binding,
  measure,
  dimensions,
}: Record<string, string>) => [period, binding, measure, dimensions].join(" ");

/** After the first portion the day of the late report still has all its own
 * evidence and its totals must be those of the run that nothing interrupted.
 * Once that evidence is trimmed too, a total that changes is withdrawn, as on
 * `main`: it may then be unknown, but it never counts anything twice. */
async function expectSameAfterEachPortion(reports: readonly Sent[]) {
  const whole = await totalsAfter(reports, 0);
  expect(await totalsAfter(reports, 1)).toEqual(whole);
  for (const portions of [2, 3]) {
    const found = await totalsAfter(reports, portions);
    const taken = new Set(
      found.filter(({ withdrawn }) => Number(withdrawn) === 1).map(keyOf),
    );
    const known = (totals: typeof found) =>
      totals.filter((total) => !taken.has(keyOf(total)));
    expect({ portions, totals: known(found) }).toEqual({
      portions,
      totals: known(whole),
    });
  }
}

const holder = (run: string, report: Report = TOKENS) =>
  runOf(run, { includesChildren: true, ...(report.runEvidence ?? {}) });

test("a child's tokens count once whichever portion a late report follows", async () => {
  await expectSameAfterEachPortion([
    sent("parent", {
      completedAtMs: DAY_ONE + HOUR,
      runEvidence: holder("parent"),
      ...TOKENS,
    }),
    sent("child", {
      completedAtMs: DAY_TWO + HOUR,
      runEvidence: runOf("child", { parentRunId: "parent" }),
      ...TOKENS,
    }),
  ]);
});

test("a child's tokens count once over a run in between", async () => {
  await expectSameAfterEachPortion([
    sent("above", {
      completedAtMs: DAY_ONE + HOUR,
      runEvidence: holder("above"),
      ...TOKENS,
    }),
    sent("between", {
      completedAtMs: DAY_ONE + HOUR,
      runEvidence: runOf("between", { parentRunId: "above" }),
    }),
    sent("below", {
      completedAtMs: DAY_TWO + HOUR,
      runEvidence: runOf("below", { parentRunId: "between" }),
      ...TOKENS,
    }),
  ]);
});

test("a charge that two runs claim counts once whichever portion a late report follows", async () => {
  const claimed = (run: string, atMs: number): Report => ({
    completedAtMs: atMs,
    runEvidence: runOf(run, {
      charges: [claimOf("shared", { occurredAtMs: atMs })],
    }),
  });
  await expectSameAfterEachPortion([
    sent("first", claimed("first", DAY_ONE + HOUR)),
    sent("second", claimed("second", DAY_TWO + HOUR)),
  ]);
});

test("the reports of one run give the same totals in either stored order", async () => {
  const totals = [];
  for (const reversed of [false, true]) {
    using f = recoveryFixture();
    const middle = [
      // The proposal names the run above; the terminal report names none.
      sent("middle", {
        ...PROPOSAL,
        completedAtMs: DAY_ONE + 2 * HOUR,
        runEvidence: runOf("middle", { parentRunId: "top" }),
      }),
      sent("middle", {
        completedAtMs: DAY_ONE + 2 * HOUR,
        runEvidence: runOf("middle"),
      }),
    ];
    const m = await started(f, [
      sent("top", {
        completedAtMs: DAY_ONE + HOUR,
        runEvidence: holder("top"),
        ...TOKENS,
      }),
      ...(reversed ? middle.reverse() : middle),
      sent("bottom", {
        completedAtMs: DAY_ONE + 3 * HOUR,
        runEvidence: runOf("bottom", { parentRunId: "middle" }),
        ...TOKENS,
      }),
    ]);
    using _hub = m.hub;
    m.clock.ms = DAY_ONE + 3 * DAY;
    await m.settle();
    totals.push(runTotals(f));
  }
  expect(totals[1]).toEqual(totals[0]);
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
