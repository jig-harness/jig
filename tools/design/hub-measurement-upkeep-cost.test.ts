import { strict as assert } from "node:assert";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { approvalReceiptUpkeep } from "../../packages/hub/src/storage/approval-receipt.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { cycleUpkeep } from "../../packages/hub/src/storage/measurement/cycle-upkeep.ts";
import {
  dayInPages,
  reopenDay,
} from "../../packages/hub/src/storage/measurement/day-pages.ts";
import { measurementOperations } from "../../packages/hub/src/storage/measurement/index.ts";
import { trimEvidence } from "../../packages/hub/src/storage/measurement/retention.ts";
import { ALPHA, DAY, DAY_ONE, HOUR } from "./hub-measurement-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

test("upkeep bounds settled merge reads and skips the finished scans on the next pass", async () => {
  using fixture = recoveryFixture();
  const { partition } = ALPHA.pull;
  const now = DAY_ONE + DAY + HOUR;
  const db = drizzle(fixture.db);
  const dialect = new SQLiteSyncDialect();
  fixture.db.run(
    "INSERT INTO measurement_progress(p,day_ms,month_ms) VALUES (?,?,?)",
    [partition, DAY_ONE + DAY, DAY_ONE],
  );

  const merge = fixture.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES (?,'forge-landed',?,1,?,?,?,'complete','{"landed":{},"version":1}')`);
  const approval = fixture.db.query(`INSERT INTO event_record
    (p,family,entity,revision,binding,occurred_ms,body)
    VALUES (?,'approval',?,1,?,?,?)`);
  fixture.db.transaction(() => {
    for (let pull = 1; pull <= 180; pull++) {
      const binding = JSON.stringify(["pull", pull]);
      merge.run(
        partition,
        JSON.stringify([binding, "merge"]),
        binding,
        DAY_ONE,
        DAY_ONE,
      );
      approval.run(
        partition,
        `trusted:${binding}`,
        binding,
        DAY_ONE,
        '{"version":1,"reviewDigest":"digest"}',
      );
    }
    for (let pull = 181; pull <= 236; pull++) {
      const binding = JSON.stringify(["pull", pull]);
      const at = DAY_ONE - (1 + (pull % 20)) * DAY;
      merge.run(partition, JSON.stringify([binding, "merge"]), binding, at, at);
    }
  })();

  let mergeRows = 0;
  let approvalReads = 0;
  let rows = 0;
  let mergePages = 0;
  const interrupted = new Error("interrupted merge page");
  const plans = new Map<string, readonly { detail: string }[]>();
  const counted: Queries = {
    all<T>(query: SQL) {
      const { sql: statement, params } = dialect.sqlToQuery(query);
      if (
        statement.includes("CROSS JOIN observation AS o") &&
        ++mergePages === 2
      )
        throw interrupted;
      const result = db.all<T>(query);
      rows += result.length;
      if (statement.includes("o.source='forge-landed'")) {
        mergeRows += result.length;
        if (!plans.has(statement))
          plans.set(
            statement,
            fixture.db
              .query<{ detail: string }, SQLQueryBindings[]>(
                `EXPLAIN QUERY PLAN ${statement}`,
              )
              .all(...(params as SQLQueryBindings[])),
          );
      }
      if (statement.includes("family='approval'")) approvalReads++;
      return result;
    },
    run: db.run.bind(db),
  };
  const cycles = cycleUpkeep();
  const storage = measurementOperations(
    {
      mutate: async (_partition, _locks, decide) => decide(counted, "upkeep"),
      purge: async () => ({ ok: true, changed: false }),
    },
    db,
    () => now,
    {},
    cycles,
  );

  let maxMergeRows = 0;
  let done = false;
  let interruptions = 0;
  for (let step = 0; step < 100; step++) {
    mergeRows = 0;
    const outcome = await storage
      .maintainMeasurements(partition)
      .catch((error: unknown) => {
        expect(error).toBe(interrupted);
        interruptions++;
      });
    if (!outcome) continue;
    expect(outcome.ok).toBe(true);
    maxMergeRows = Math.max(maxMergeRows, mergeRows);
    if (outcome.ok && !outcome.changed && !("more" in outcome)) {
      done = true;
      break;
    }
  }
  expect(done).toBe(true);
  expect(interruptions).toBe(1);
  expect(maxMergeRows).toBe(16);
  expect(
    fixture.db
      .query(
        "SELECT json_extract(stats,'$.missing') AS missing FROM period_summary WHERE p=? AND start_ms=? AND measure='cycle-time-ms'",
      )
      .get(partition, DAY_ONE),
  ).toEqual({ missing: 180 });
  const mergePlans = [...plans.values()].flat().map(({ detail }) => detail);
  expect(
    mergePlans.some((detail) =>
      detail.includes("(p=? AND source=? AND (event_id,revision)>("),
    ),
  ).toBe(true);
  expect(
    mergePlans.some((detail) =>
      detail.includes("(p=? AND source=? AND event_id=? AND revision=?)"),
    ),
  ).toBe(true);

  mergeRows = 0;
  approvalReads = 0;
  rows = 0;
  expect(await storage.maintainMeasurements(partition)).toEqual({
    ok: true,
    changed: false,
  });
  expect(mergeRows).toBe(0);
  expect(approvalReads).toBe(0);
  // Two for each step, which counts its writes, and the progress of some.
  expect(rows).toBeLessThan(32);

  const newPull = '["pull",900]';
  merge.run(partition, JSON.stringify([newPull, "merge"]), newPull, now, now);
  cycles.committed([
    {
      table: "observation",
      before: null,
      after: {
        p: partition,
        source: "forge-landed",
        binding: newPull,
        event_id: JSON.stringify([newPull, "merge"]),
        revision: 1,
        occurred_ms: now,
      },
    },
  ]);
  expect(await storage.maintainMeasurements(partition)).toEqual({
    ok: true,
    changed: false,
  });
  expect(mergeRows).toBe(0);
});

test("legacy receipts with equal dates resume after a discarded page and stay within the write budget", () => {
  using fixture = recoveryFixture();
  const { partition, target } = ALPHA.pull;
  const insert = fixture.db.query(`INSERT INTO event_record
    (p,family,entity,revision,binding,occurred_ms,body)
    VALUES (?,'approval',?,?,?,?,'{"version":1,"events":[]}')`);
  for (let revision = 1; revision <= 40; revision++)
    insert.run(partition, "same-pull", revision, target, DAY_ONE);
  insert.run(partition, "next-day", 1, target, DAY_ONE + DAY);

  const compact = approvalReceiptUpkeep();
  const db = drizzle(fixture.db);
  const step = (cutoff: number) => compact(db, partition, cutoff);
  const inline = fixture.db.query<{ n: number }, []>(
    "SELECT count(*) AS n FROM event_record WHERE json_type(body,'$.events') IS NOT NULL",
  );
  const remaining = () => inline.get()?.n ?? 0;
  const cutoff = DAY_ONE + DAY;
  expect(step(cutoff)).toBe(true);
  fixture.db.run("BEGIN");
  expect(step(cutoff)).toBe(true);
  expect(remaining()).toBe(25);
  fixture.db.run("ROLLBACK");
  expect(remaining()).toBe(41);

  let max = 0;
  let more = true;
  for (let index = 0; index < 12 && more; index++) {
    const before = remaining();
    more = step(cutoff);
    max = Math.max(max, before - remaining());
  }
  expect(more).toBe(false);
  expect(max).toBe(16);
  expect(remaining()).toBe(1);
  expect(step(cutoff)).toBe(false);
  for (let index = 0; index < 6 && step(cutoff + DAY); index++) {
    // The following date makes the newer receipt eligible.
  }
  expect(remaining()).toBe(0);
});

/** How SQLite reads what one step of the expiry of a partition asks for. */
function expiryPlan(partition: string, seed?: (db: Database) => void) {
  using fixture = recoveryFixture();
  fixture.db.run(
    "INSERT INTO measurement_progress(p,day_ms,month_ms) VALUES (?,?,?)",
    [partition, DAY_ONE + DAY, DAY_ONE],
  );
  seed?.(fixture.db);
  const db = drizzle(fixture.db);
  const dialect = new SQLiteSyncDialect();
  const plans: { statement: string; detail: string }[] = [];
  const planned: Queries = {
    all<T>(query: SQL) {
      const { sql: statement, params } = dialect.sqlToQuery(query);
      const steps = fixture.db
        .query<{ detail: string }, SQLQueryBindings[]>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )
        .all(...(params as SQLQueryBindings[]));
      plans.push(...steps.map(({ detail }) => ({ statement, detail })));
      return db.all<T>(query);
    },
    run: db.run.bind(db),
  };
  trimEvidence(planned, partition, DAY_ONE + 40 * DAY);
  return plans;
}

test("expiring work evidence looks for later evidence through an index", () => {
  // `l` is the later evidence, 28 days of it.
  const later = expiryPlan("work", (db) =>
    db.run(`INSERT INTO observation
      (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
      VALUES ('work','["host","h"]','["result","w",1,"terminal"]',1,'b',${DAY_ONE},${DAY_ONE},'complete','{}')`),
  ).map(({ detail }) => detail);
  expect(later.filter((detail) => /^(?:SEARCH|SCAN) l /.test(detail))).toEqual([
    "SEARCH l USING INDEX observation_parent (p=? AND parent_id=?)",
    "SEARCH l USING INDEX observation_event (p=? AND event_id>? AND event_id<?)",
    "SEARCH l USING INDEX work_history (p=? AND work_id=? AND attempt_no=?)",
  ]);
});

test("old checks go from the oldest on, without a look at the newer ones", () => {
  const checks = expiryPlan(ALPHA.pull.partition).filter(({ statement }) =>
    statement.includes("o.source='ci'"),
  );
  expect(checks.map(({ detail }) => detail)).toContain(
    "SEARCH o USING INDEX observation_counted (p=? AND <expr><?)",
  );
});

test("a page of checks takes few statements, and a day counted again as few pages", () => {
  using fixture = recoveryFixture();
  const { partition } = ALPHA.pull;
  const db = drizzle(fixture.db);
  const insert = fixture.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,observed_ms,coverage,details)
    VALUES (?,'ci',?,1,'["commit","c"]',?,'complete','{"observation":{"status":"passed"},"version":1}')`);
  fixture.db.transaction(() => {
    for (let check = 0; check < 2_100; check++)
      insert.run(partition, `trusted:check-${check}`, DAY_ONE + check);
  })();
  let statements = 0;
  const counted: Queries = {
    all<T>(query: SQL) {
      statements++;
      return db.all<T>(query);
    },
    run: db.run.bind(db),
  };
  /** The statements of each page until the day has its totals. */
  const finish = () => {
    const pages: number[] = [];
    for (let isDone = false; !isDone; ) {
      assert(pages.length < 100, "the day did not end");
      statements = 0;
      isDone = dayInPages(counted, partition, DAY_ONE) !== undefined;
      pages.push(statements);
    }
    return pages;
  };
  const first = finish();
  expect(first).toHaveLength(11);
  expect(Math.max(...first)).toBeLessThan(20);
  reopenDay(counted, partition, DAY_ONE, true);
  // A page kept on its own would need another one to see that it has ended.
  expect(finish()).toHaveLength(11);
});
