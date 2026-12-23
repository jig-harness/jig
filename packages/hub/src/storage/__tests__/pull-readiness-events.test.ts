import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { sameVerdictForAtLeast } from "../pull-readiness.ts";
import type { SourceItemView } from "../source-model.ts";

const HOUR = 3_600_000;
const NOW = 3_700_000;

function storage(
  sqlite: Database,
  events: readonly { atMs: number; reasons: string[] }[],
) {
  sqlite.exec(
    `CREATE TABLE event_record (p TEXT, family TEXT, entity TEXT, revision BIGINT,
      binding TEXT, occurred_ms BIGINT, body TEXT)`,
  );
  for (const [index, { atMs, reasons }] of events.entries())
    sqlite.run("INSERT INTO event_record VALUES (?,?,?,?,?,?,?)", [
      "repo:forge:1",
      "pull-readiness",
      '["pull",7]',
      index + 1,
      '["pull",7]',
      atMs,
      JSON.stringify({
        version: 1,
        headSha: "h",
        baseSha: "b",
        verdict: { reasons, checks: null },
      }),
    ]);
  const dialect = new SQLiteSyncDialect();
  const db = drizzle(sqlite);
  return {
    all<Row>(query: SQL): Row[] {
      const { sql, params } = dialect.sqlToQuery(query);
      return sqlite
        .query<Row, SQLQueryBindings[]>(sql)
        .all(...(params as SQLQueryBindings[]));
    },
    run: db.run.bind(db),
  };
}

const item = {
  partition: "repo:forge:1",
  item: '["pull",7]',
} as unknown as SourceItemView;

test("a verdict that every read repeated past the bound has stood that long", () => {
  using sqlite = new Database(":memory:", { safeIntegers: true });
  const db = storage(sqlite, [
    { atMs: 0, reasons: ["evidence"] },
    { atMs: 1_000_000, reasons: ["evidence"] },
    { atMs: 2_000_000, reasons: ["evidence"] },
    { atMs: 3_600_000, reasons: ["evidence"] },
  ]);
  expect(sameVerdictForAtLeast(db, item, NOW, HOUR)).toBe(true);
});

test("a verdict that changed within the bound has not stood that long", () => {
  using sqlite = new Database(":memory:", { safeIntegers: true });
  const db = storage(sqlite, [
    { atMs: 0, reasons: ["evidence"] },
    { atMs: 1_000_000, reasons: ["check-failed"] },
    { atMs: 2_000_000, reasons: ["evidence"] },
    { atMs: 3_600_000, reasons: ["evidence"] },
  ]);
  expect(sameVerdictForAtLeast(db, item, NOW, HOUR)).toBe(false);
});

test("a pull read only within the bound has not waited that long", () => {
  using sqlite = new Database(":memory:", { safeIntegers: true });
  const db = storage(sqlite, [
    { atMs: 1_000_000, reasons: ["evidence"] },
    { atMs: 3_600_000, reasons: ["evidence"] },
  ]);
  expect(sameVerdictForAtLeast(db, item, NOW, HOUR)).toBe(false);
});
