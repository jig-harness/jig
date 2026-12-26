// Scope: what the expiry of old work reads. Rows that have to stay are looked
// at once and not again at each step, and whatever happens between two steps,
// the rows that are left are those that a look at all of them would leave.
import { strict as assert } from "node:assert";
import type { SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { trimEvidence } from "../../packages/hub/src/storage/measurement/retention.ts";
import {
  ALPHA,
  DAY,
  DAY_ONE,
  type MeasuredHub,
  REPOSITORIES,
  runOf,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { accepted, onPostgres } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const NOW = DAY_ONE + 60 * DAY;
/** How many old rows one step looks at when all of them have to stay. */
const LOOKED_AT = 200;

type Run = readonly [run: string, atMs: number, parent?: string];

/** Runs of the work partition, each with its one report. */
function addRuns(f: Fixture, runs: readonly Run[]) {
  const text = (at: number) => `CAST(json_extract(value,'$[${at}]') AS TEXT)`;
  const time = "CAST(json_extract(value,'$[1]') AS INTEGER)";
  f.db
    .query(`INSERT INTO observation
      (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,run_id,parent_id,boundary,details)
      SELECT 'work','["host","h"]',${text(3)},1,'b',${time},${time},'complete',
        ${text(0)},1,${text(0)},${text(2)},'["owner/repository"]',
        '{"outcome":"completed","resultKind":"terminal","version":1}' FROM json_each(?)`)
    .run(
      JSON.stringify(
        runs.map(([run, atMs, parent = null]) => [
          run,
          atMs,
          parent,
          JSON.stringify(["result", run, 1, "terminal"]),
        ]),
      ),
    );
}

const many = (count: number, runOfIndex: (index: number) => Run) =>
  Array.from({ length: count }, (_, index) => runOfIndex(index));

/** Old runs that stay, because a younger one is counted in each of them. */
const staying = (count: number, atMs: number, name = "stays") =>
  many(count, (index) => [`${name}-${index}`, atMs + index]);
const younger = (count: number, name = "stays") =>
  many(count, (index) => [
    `younger-${name}-${index}`,
    NOW - DAY - index,
    `${name}-${index}`,
  ]);
const going = (count: number, atMs: number) =>
  many(count, (index) => [`goes-${index}`, atMs + index]);

const storedRuns = (f: Fixture) =>
  f.db
    .query<{ run_id: string }, []>(
      "SELECT run_id FROM observation WHERE p='work' ORDER BY run_id",
    )
    .all()
    .map(({ run_id }) => run_id);
const left = (f: Fixture, name = "goes") =>
  storedRuns(f).filter((run) => run.startsWith(`${name}-`)).length;

/** The rows that PostgreSQL took from its tables, by what it says of a plan. */
function rowsTaken(plan: readonly string[]) {
  let rows = 0;
  let loops = 0;
  for (const line of plan) {
    const node = /\(actual rows=([\d.]+) loops=(\d+)\)/.exec(line);
    if (node) {
      loops = / Scan .*\bon \w/.test(line) ? Number(node[2]) : 0;
      rows += loops * Number(node[1]);
    } else if (line.includes("(never executed)")) loops = 0;
    rows += loops * Number(/Rows Removed by .*: (\d+)/.exec(line)?.[1] ?? 0);
  }
  return rows;
}

/** The most rows that PostgreSQL reads for the questions of one step, until
 * all that has had its time is gone. */
function mostRowsRead(kept: number) {
  using f = recoveryFixture();
  f.db.run(
    "INSERT INTO measurement_progress(p,day_ms,month_ms) VALUES ('work',?,?)",
    [NOW, DAY_ONE],
  );
  addRuns(f, [
    ...staying(kept, DAY_ONE),
    ...younger(kept),
    ...going(100, DAY_ONE + DAY),
    // Without these, a table of 400 rows is read whole rather than by index.
    ...many(Math.max(0, 6_000 - 2 * kept), (index) => [
      `new-${index}`,
      NOW - DAY,
    ]),
  ]);
  f.db.run("ANALYZE observation");
  const db: Queries = drizzle(f.db);
  const dialect = new SQLiteSyncDialect();
  let rows = 0;
  const explained: Queries = {
    all<Row>(query: SQL) {
      const { sql, params } = dialect.sqlToQuery(query);
      const plan = f.db
        .query<Record<string, string>, SQLQueryBindings[]>(
          `EXPLAIN (ANALYZE, TIMING OFF) ${sql}`,
        )
        .all(...(params as SQLQueryBindings[]));
      rows += rowsTaken(plan.flatMap((line) => Object.values(line)));
      return db.all<Row>(query);
    },
    run: db.run.bind(db),
  };
  let most = 0;
  for (let step = 0; left(f) > 0; step++) {
    assert(step < 100, "the expiry did not end");
    rows = 0;
    trimEvidence(explained, "work", NOW);
    most = Math.max(most, rows);
  }
  expect(left(f, "stays")).toBe(kept);
  return most;
}

test.skipIf(!onPostgres)(
  "a step of the expiry reads no more rows when ten times as many have to stay",
  () => {
    const [few, tenfold] = [mostRowsRead(400), mostRowsRead(4_000)];
    expect(few).toBeGreaterThan(0);
    expect(tenfold).toBeLessThan(few * 1.2);
  },
);

/** A Hub whose days are all stored, with these old runs added afterwards. */
async function settledHub(f: Fixture, runs: readonly Run[]) {
  const m = await startedHub(f);
  m.clock.ms = NOW;
  await m.settle();
  addRuns(f, runs);
  return m;
}

async function step(m: MeasuredHub) {
  const outcome = await m.hub.maintainMeasurements("work");
  assert(outcome.ok, "expected upkeep to go on");
  return outcome;
}

/** Take steps until one of them removes something. */
async function firstRemoval(m: MeasuredHub) {
  for (let steps = 1; steps < 100; steps++) {
    const outcome = await step(m);
    if (outcome.changed) return steps;
    assert("more" in outcome, "nothing was removed");
  }
  return assert.fail("nothing was removed");
}

test("rows that stay are looked at in parts, and what comes after them goes", async () => {
  using f = recoveryFixture();
  const m = await settledHub(f, [
    ...staying(2 * LOOKED_AT, DAY_ONE),
    ...younger(2 * LOOKED_AT),
    ...going(90, DAY_ONE + DAY),
  ]);
  using _hub = m.hub;
  expect(await step(m)).toEqual({ ok: true, changed: false, more: true });
  expect(await step(m)).toEqual({ ok: true, changed: false, more: true });
  expect(await step(m)).toEqual({ ok: true, changed: true });
  expect(left(f)).toBe(50);
  await m.settle();
  expect(left(f)).toBe(0);
  expect(left(f, "stays")).toBe(2 * LOOKED_AT);
  // Nothing is left to look at, so the next pass ends at once.
  expect(await step(m)).toEqual({ ok: true, changed: false });
});

test("rows that stay and rows that go take turns", async () => {
  using f = recoveryFixture();
  const m = await settledHub(f, [
    ...staying(150, DAY_ONE),
    ...younger(150),
    ...going(150, DAY_ONE),
  ]);
  using _hub = m.hub;
  await m.settle();
  expect(left(f)).toBe(0);
  expect(left(f, "stays")).toBe(150);
});

test("a report that arrives late, before the rows already looked at, goes as well", async () => {
  using f = recoveryFixture();
  const m = await settledHub(f, [
    ...staying(LOOKED_AT, DAY_ONE + DAY),
    ...younger(LOOKED_AT),
    ...going(90, DAY_ONE + 2 * DAY),
  ]);
  using _hub = m.hub;
  await firstRemoval(m);
  expect(
    await m.report(ALPHA, {
      completedAtMs: DAY_ONE + 13 * 3_600_000,
      runEvidence: runOf("late-1"),
    }),
  ).toMatchObject({ ok: true, changed: true });
  expect(left(f, "late")).toBe(1);
  await m.settle();
  expect(left(f)).toBe(0);
  expect(left(f, "late")).toBe(0);
  expect(left(f, "stays")).toBe(LOOKED_AT);
});

test("a report that arrives late, in the millisecond of the last row looked at, goes as well", async () => {
  using f = recoveryFixture();
  const at = DAY_ONE + 13 * 3_600_000;
  // The late report's event begins with "result","alpha", before these.
  const m = await settledHub(f, [["stays-0", at], ...younger(1)]);
  using _hub = m.hub;
  await m.settle();
  expect(
    await m.report(ALPHA, {
      completedAtMs: at,
      runEvidence: runOf("late-1"),
    }),
  ).toMatchObject({ ok: true, changed: true });
  expect(left(f, "late")).toBe(1);
  await m.settle();
  expect(left(f, "late")).toBe(0);
  expect(left(f, "stays")).toBe(1);
});

test("rows go once a purge took what they stayed for", async () => {
  using f = recoveryFixture();
  const m = await settledHub(f, [
    ...staying(LOOKED_AT, DAY_ONE),
    ...younger(LOOKED_AT),
    ...going(90, DAY_ONE + DAY),
  ]);
  using _hub = m.hub;
  await firstRemoval(m);
  // The purge ends before the old rows, which name another repository.
  f.db.run(
    `UPDATE observation SET boundary='["owner/other"]' WHERE p='work' AND run_id LIKE 'stays-%'`,
  );
  const [purged] = REPOSITORIES;
  assert(purged, "expected a repository");
  expect(await m.hub.purgeMeasurements(purged)).toEqual(accepted);
  await m.settle();
  expect(left(f, "younger")).toBe(0);
  expect(left(f, "stays")).toBe(0);
});

test("rows go once what they stayed for is old as well", async () => {
  using f = recoveryFixture();
  const m = await settledHub(f, [...staying(50, DAY_ONE), ...younger(50)]);
  using _hub = m.hub;
  await m.settle();
  expect(left(f, "stays")).toBe(50);
  m.clock.ms = NOW + 40 * DAY;
  await m.settle();
  expect(storedRuns(f)).toEqual([]);
});

test("a check whose first report said a younger time leaves nothing behind", async () => {
  using f = recoveryFixture();
  const m = await settledHub(f, [
    ["parent-1", DAY_ONE],
    ...staying(LOOKED_AT, DAY_ONE + DAY),
    ...younger(LOOKED_AT),
    // The first report of a check said a later time than the second one.
    ["corrected-1", NOW - DAY, "parent-1"],
  ]);
  using _hub = m.hub;
  f.db.run(
    `UPDATE observation SET event_id='["check","corrected-1"]' WHERE p='work' AND run_id='corrected-1'`,
  );
  f.db.run(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,run_id,parent_id,boundary,details)
    SELECT p,source,event_id,2,binding,${DAY_ONE + 2 * DAY},observed_ms,coverage,work_id,attempt_no,run_id,NULL,boundary,details
      FROM observation WHERE p='work' AND run_id='corrected-1'`);
  await m.settle();
  expect(left(f, "corrected")).toBe(0);
  expect(left(f, "parent")).toBe(0);
  expect(left(f, "stays")).toBe(LOOKED_AT);
});

test("a step that is undone is taken again", async () => {
  using f = recoveryFixture();
  const m = await settledHub(f, [
    ...staying(LOOKED_AT, DAY_ONE),
    ...younger(LOOKED_AT),
    ...going(90, DAY_ONE + DAY),
  ]);
  using _hub = m.hub;
  expect(await step(m)).toEqual({ ok: true, changed: false, more: true });
  // The charges come after the work, so this undoes what the step removed.
  f.db.run(`INSERT INTO charge
    (p,provider,account_id,charge_id,revision,binding,occurred_ms,merge_ms,amount_micro,currency)
    VALUES ('work','provider','account','old',1,'b',${DAY_ONE},${DAY_ONE},1,'USD')`);
  f.db.run(
    `CREATE TRIGGER refused BEFORE DELETE ON charge WHEN OLD.charge_id='old'
      BEGIN SELECT RAISE(ABORT,'refused'); END`,
  );
  await expect(m.hub.maintainMeasurements("work")).rejects.toThrow();
  expect(left(f)).toBe(90);
  f.db.run("DROP TRIGGER refused");
  await m.settle();
  expect(left(f)).toBe(0);
});
