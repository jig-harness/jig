import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { DamagedSharedRecord, markPastDamage } from "../past-damage.ts";
import { quarantineState } from "../records.ts";

test("the quarantine check visits only effects whose status could still block admission", () => {
  using sqlite = new Database(":memory:", { safeIntegers: true });
  sqlite.exec(`CREATE TABLE instance_root (singleton INTEGER PRIMARY KEY, quarantine_until BIGINT);
    INSERT INTO instance_root VALUES (1, 100);
    CREATE TABLE effect (p TEXT, status TEXT, expires_ms BIGINT, reservation TEXT, consumed_ms BIGINT, evidence TEXT);
    CREATE INDEX expiry_due ON effect(p,status,expires_ms,reservation);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500)
    INSERT INTO effect SELECT 'work','confirmed-applied',101,CAST(i AS TEXT),10,'{}' FROM n;
    INSERT INTO effect VALUES
      ('work','escalated',101,'voluntary',10,'{"reason":"host-uncertain"}'),
      ('work','escalated',101,'unconsumed',NULL,'{"reason":"host-revoked"}'),
      ('work','running',101,'later',100,'{}')`);

  let visits = 0;
  sqlite.function("visit_effect", () => {
    visits++;
    return 1;
  });
  const dialect = new SQLiteSyncDialect();
  const db = drizzle(sqlite);
  const storage = {
    all<Row>(query: SQL): Row[] {
      const { sql, params } = dialect.sqlToQuery(query);
      // Count visits even when the remaining predicates return no rows.
      const tracked = sql.replace(
        /FROM effect\s+WHERE/,
        "FROM effect WHERE visit_effect() AND",
      );
      return sqlite
        .query<Row, SQLQueryBindings[]>(tracked)
        .all(...(params as SQLQueryBindings[]));
    },
    run: db.run.bind(db),
  };
  expect(quarantineState(storage, 101)).toEqual({
    active: false,
    endsAtMs: null,
  });
  expect(visits).toBe(3);

  for (const status of ["possibly-started", "possibly-sent", "running"]) {
    sqlite.run("INSERT INTO effect VALUES ('work',?,101,'unsettled',99,'{}')", [
      status,
    ]);
    expect(quarantineState(storage, 101)).toEqual({
      active: true,
      endsAtMs: null,
    });
    sqlite.run("DELETE FROM effect WHERE reservation='unsettled'");
  }

  sqlite.exec(
    `INSERT INTO effect VALUES ('work','escalated',101,'revoked',10,'{"reason":"host-revoked"}')`,
  );
  expect(quarantineState(storage, 101)).toEqual({
    active: true,
    endsAtMs: null,
  });

  // Past damaged records, evidence that can't be read decides nothing. Alone it
  // ends a read, and never as the damage of the one item that was read.
  const pinned = new Map<string, unknown>();
  markPastDamage(pinned);
  const past = { ...storage, pinned };
  const state = () => quarantineState(past, 101).active;
  expect(state()).toBe(true);
  sqlite.exec("DELETE FROM effect WHERE reservation='revoked'");
  expect(state()).toBe(false);
  sqlite.exec(
    `UPDATE effect SET evidence='{"reason":' WHERE reservation='voluntary'`,
  );
  expect(state()).toBe(true);
  expect(() => quarantineState(storage, 101)).toThrow("malformed JSON");
  sqlite.exec("UPDATE instance_root SET quarantine_until=-1");
  expect(state).toThrow(DamagedSharedRecord);
});
