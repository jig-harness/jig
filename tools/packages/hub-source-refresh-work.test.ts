import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { sourceReadOperations } from "../../packages/hub/src/storage/source-reads.ts";
import { openIntakeStorage, REPO_PARTITION } from "./hub-intake-fixture.ts";

const dialect = new SQLiteSyncDialect();
const target = '["pull",7]';

test("refreshes the saved first page only after a source decision or retry deadline", () => {
  using on = openIntakeStorage();
  using sqlite = new Database(on.config.databasePath, { safeIntegers: true });
  const db = drizzle(sqlite);
  let queueReads = 0;
  const queries: Queries = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      if (dialect.sqlToQuery(query).sql.includes("WITH stale")) queueReads++;
      return db.all<T>(query);
    },
  };
  const pending = sourceReadOperations(
    queries,
    () => undefined,
  ).pendingSourceRefreshes;
  const due = (now: number) => pending(REPO_PARTITION, 10, now);
  expect(due(10)).toEqual([]);
  expect(due(20)).toEqual([]);
  expect(queueReads).toBe(1);

  expect(
    on.storage.recordCoverageGap({
      partition: REPO_PARTITION,
      target,
      reason: "not-visible",
      observedAtMs: 21,
      holdUntilAtMs: 30,
    }).ok,
  ).toBe(true);
  expect(due(21)).toEqual([]);
  expect(due(29)).toEqual([]);
  // Earlier than the last call, still within this page’s validity window.
  expect(due(25)).toEqual([]);
  expect(queueReads).toBe(2);
  const expected = [{ partition: REPO_PARTITION, target, holdUntilAtMs: 30 }];
  expect(due(30)).toEqual(expected);
  expect(due(31)).toEqual(expected);
  expect(queueReads).toBe(3);
  expect(due(29)).toEqual([]);
  expect(queueReads).toBe(4);
});
