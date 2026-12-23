import type { SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { trimEvidence } from "../../packages/hub/src/storage/measurement/retention.ts";
import { ALPHA, DAY_ONE, DAY } from "./hub-measurement-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

test("trimming source reports reads dates only on superseded revisions", () => {
  using fixture = recoveryFixture();
  const { partition } = ALPHA.pull;
  const insert = fixture.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,observed_ms,coverage,details)
    VALUES (?,'forge',?,?,'["pull",7]',?,'complete','{}')`);
  for (let item = 0; item < 500; item++)
    insert.run(partition, `report-${item}`, 1, DAY_ONE);
  insert.run(partition, "report-17", 2, DAY_ONE + DAY);
  insert.run(partition, "recent", 1, DAY_ONE + 40 * DAY);
  insert.run(partition, "recent", 2, DAY_ONE + 40 * DAY);

  const db = drizzle(fixture.db);
  const dialect = new SQLiteSyncDialect();
  let dates = 0;
  fixture.db.function("read_report_date", (value) => {
    dates++;
    return value;
  });
  trimEvidence(
    {
      all: db.all.bind(db),
      run(query: SQL) {
        const statement = dialect.sqlToQuery(query);
        if (!statement.sql.includes("o.source IN ('tracker','forge')"))
          return db.run(query);
        return fixture.db.run(
          statement.sql.replaceAll(
            "o.observed_ms",
            "read_report_date(o.observed_ms)",
          ),
          statement.params as SQLQueryBindings[],
        );
      },
    },
    partition,
    DAY_ONE + 40 * DAY,
  );
  const remaining = fixture.db.query<{ key: string }, [string]>(
    `SELECT event_id || ':' || revision AS key FROM observation WHERE p=? AND source='forge'`,
  );
  const current = Array.from(
    { length: 500 },
    (_, item) => `report-${item}:${item === 17 ? 2 : 1}`,
  );
  expect(
    remaining
      .all(partition)
      .map(({ key }) => key)
      .sort(),
  ).toEqual([...current, "recent:1", "recent:2"].sort());
  expect(dates).toBe(2);
});
