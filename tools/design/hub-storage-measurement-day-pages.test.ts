// A finished day with far more facts than one decision may read: it is counted
// in pages, and nothing is lost or counted twice when something happens between
// two of them.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  enableLoopStalls,
  observeLoopPass,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import {
  ALPHA,
  BETA,
  claimOf,
  DAY,
  DAY_ONE,
  DOLLAR,
  HOUR,
  helpersOf,
  type MeasuredHub,
  runOf,
  startedHub,
} from "./hub-measurement-fixture.ts";
import {
  type Fixture,
  open,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const { partition } = ALPHA.pull;
const CHECKS = 1_100;
/** A page reads its keys, and each check at its first and its newest report. */
const MOST_ROWS = 700;

/** Checks of the first day, ten at a time seen in the same moment. */
function seed(f: Fixture) {
  const insert = f.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES (?,'ci',?,1,'["commit","c"]',NULL,?,'complete',?)`);
  f.db.transaction(() => {
    for (let check = 0; check < CHECKS; check++)
      insert.run(
        partition,
        `trusted:check-${check}`,
        DAY_ONE + HOUR + Math.floor(check / 10) * 60_000,
        JSON.stringify({
          observation: { status: check % 4 ? "passed" : "failed" },
          version: 1,
        }),
      );
  })();
}

/** The stored checks of a day by status, or none while it is not stored. */
function stored(f: Fixture, startMs = DAY_ONE) {
  const rows = f.db
    .query<{ dimensions: string; stats: string }, [string, number]>(
      `SELECT dimensions,stats FROM period_summary
        WHERE p=? AND start_ms=? AND resolution='day' AND measure='check-runs'`,
    )
    .all(partition, startMs);
  return Object.fromEntries(
    rows
      .map(({ dimensions, stats }): [string, number] => [
        (JSON.parse(dimensions) as { status: string }).status,
        (JSON.parse(stats) as { count: number }).count,
      ])
      .filter(([, count]) => count > 0),
  );
}
const WHOLE = { failed: CHECKS / 4, passed: (CHECKS * 3) / 4 };

async function pages(m: MeasuredHub, count: number) {
  for (let page = 0; page < count; page++)
    expect(await m.hub.maintainMeasurements(partition)).toEqual({
      ok: true,
      changed: false,
      more: true,
    });
}

/** A Hub just after midnight, with a day of many checks behind it. */
async function afterMidnight(f: Fixture) {
  const m = await startedHub(f, { ms: DAY_ONE });
  seed(f);
  m.clock.ms = DAY_ONE + DAY + HOUR;
  return m;
}

/** Record something as it was seen at another time. */
async function seenAt(m: MeasuredHub, ms: number, act: () => Promise<unknown>) {
  const now = m.clock.ms;
  m.clock.ms = ms;
  await act();
  m.clock.ms = now;
}

/** Run the daily pass and answer how many rows each of its decisions read. */
async function rowsRead(m: MeasuredHub, p: string) {
  const rows: number[] = [];
  using _monitor = enableLoopStalls({
    limitMs: -1,
    emit: (stall) => rows.push(stall.rows),
  });
  for (let step = 0; ; step++) {
    assert(step < 100, "upkeep did not end");
    const outcome = await observeLoopPass("measurement-upkeep", () =>
      m.hub.maintainMeasurements(p),
    );
    await Bun.sleep(1);
    assert(outcome.ok);
    if (!outcome.changed && !("more" in outcome)) return rows;
  }
}

test("no decision of the daily pass reads more than one page of a day", async () => {
  using f = recoveryFixture();
  const m = await afterMidnight(f);
  using _hub = m.hub;
  const rows = await rowsRead(m, partition);
  expect(rows.reduce((sum, read) => sum + read, 0)).toBeGreaterThan(CHECKS);
  expect(Math.max(...rows)).toBeLessThan(MOST_ROWS);
  expect(stored(f)).toEqual(WHOLE);
});

test("a page of runs is smaller, because each one asks for much more", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f, { ms: DAY_ONE });
  using _hub = m.hub;
  const insert = f.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,run_id,boundary,details)
    VALUES ('work','["host","seed"]',?,1,'seed',NULL,?,'complete',?,'[]',?)`);
  f.db.transaction(() => {
    for (let run = 0; run < 100; run++)
      insert.run(
        `["result","seed-${run}",1,"terminal"]`,
        DAY_ONE + HOUR + run,
        `run-${run}`,
        '{"outcome":"completed","resultKind":"terminal","version":1}',
      );
  })();
  m.clock.ms = DAY_ONE + DAY + HOUR;
  const rows = await rowsRead(m, "work");
  expect(rows.reduce((sum, read) => sum + read, 0)).toBeGreaterThan(200);
  expect(Math.max(...rows)).toBeLessThan(100);
});

test("a Hub that stops between two pages has stored nothing and counts the day again", async () => {
  using f = recoveryFixture();
  const m = await afterMidnight(f);
  await pages(m, 3);
  expect(stored(f)).toEqual({});
  const { fence } = m.hub;
  await m.hub.stop();
  using hub = await open(f, { expectedFence: fence, now: () => m.clock.ms });
  const again = helpersOf(hub, m.clock);
  await again.settle();
  expect(stored(f)).toEqual(WHOLE);
  await again.settle();
  expect(stored(f)).toEqual(WHOLE);
});

test("evidence that arrives between two pages is counted once, wherever it belongs", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f, { ms: DAY_ONE + HOUR });
  using _hub = m.hub;
  await m.readChecks(ALPHA, { first: "running" });
  seed(f);
  m.clock.ms = DAY_ONE + DAY + HOUR;
  await pages(m, 3);
  // One in a page that is counted, one in a page that is not, and the end of
  // a check that a counted page has as running.
  await seenAt(m, DAY_ONE + HOUR + 1, () =>
    m.readChecks(ALPHA, { early: "failed" }),
  );
  await seenAt(m, DAY_ONE + 20 * HOUR, () =>
    m.readChecks(ALPHA, { late: "failed" }),
  );
  await m.readChecks(ALPHA, { first: "passed" });
  await m.settle();
  expect(stored(f)).toEqual({
    ...WHOLE,
    passed: WHOLE.passed + 1,
    failed: WHOLE.failed + 2,
  });
});

test("evidence for a day before the one being counted is not passed over", async () => {
  using f = recoveryFixture();
  const m = await afterMidnight(f);
  using _hub = m.hub;
  await pages(m, 3);
  await seenAt(m, DAY_ONE - DAY + HOUR, () =>
    m.readChecks(ALPHA, { before: "passed" }),
  );
  await m.settle();
  expect(stored(f, DAY_ONE - DAY)).toEqual({ passed: 1 });
  expect(stored(f)).toEqual(WHOLE);
});

test("a claim in a counted page stands once a late report rules out the other one", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const claims = (chargeId: string, hour: number) => ({
    charges: [claimOf(chargeId, { occurredAtMs: DAY_ONE + hour * HOUR })],
  });
  const completedAtMs = DAY_ONE + 23 * HOUR;
  // Two runs claim one charge, and the claim of the child stands for both.
  await m.report(BETA, {
    completedAtMs,
    runEvidence: runOf("other", claims("shared", 1)),
  });
  await m.report(ALPHA, {
    ...({ resultKind: "proposal" } as object),
    completedAtMs,
    runEvidence: runOf("child", {
      parentRunId: "parent",
      ...claims("shared", 22),
    }),
  });
  const filler = f.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES ('work','["host","filler"]',?,1,'filler',NULL,?,'complete','{"version":1}')`);
  f.db.transaction(() => {
    for (let check = 0; check < 500; check++)
      filler.run(`["check",${check}]`, DAY_ONE + 2 * HOUR + check);
  })();
  m.clock.ms = DAY_ONE + DAY + HOUR;
  for (let page = 0; page < 4; page++)
    expect(await m.hub.maintainMeasurements("work")).toMatchObject({
      more: true,
    });
  // The parent holds what its child claimed, so the other claim stands now.
  await m.report(ALPHA, {
    completedAtMs,
    runEvidence: runOf("parent", {
      includesChildren: true,
      ...claims("own", 22),
    }),
  });
  await m.settle();
  const spent = f.db
    .query<{ stats: string }, [number]>(
      `SELECT stats FROM period_summary WHERE p='work' AND start_ms=?
        AND resolution='day' AND measure='reported-spend'`,
    )
    .all(DAY_ONE)
    .map(({ stats }) => (JSON.parse(stats) as { total: number }).total);
  expect(spent.reduce((sum, total) => sum + total, 0)).toBe(2 * DOLLAR);
});
