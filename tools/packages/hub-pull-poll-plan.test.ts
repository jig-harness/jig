import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { pullReadinessOperations } from "../../packages/hub/src/storage/pull-readiness.ts";
import { authoredNumbers } from "../../packages/hub/src/storage/pull-takeover.ts";
import { openIntakeStorage, REPO_PARTITION } from "./hub-intake-fixture.ts";

test("the pull poll visits only pull keys and seeks each candidate by its full key", () => {
  using on = openIntakeStorage();
  using sqlite = new Database(on.config.databasePath);
  const db = drizzle(sqlite);
  const plans: string[] = [];
  const queries: Queries = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      plans.push(
        ...db
          .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
          .map(({ detail }) => detail),
      );
      return db.all<T>(query);
    },
  };
  const nowMs = 1;
  db.run(sql`INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
    family_revision,evidence_rev,presence,author) VALUES
    (${REPO_PARTITION},'["pull",7]','pull','open','1',7,'{}',1,'{}','robot')`);
  const polls = pullReadinessOperations(queries);
  expect(
    polls.pullsToRead(REPO_PARTITION, "example/project", nowMs, ["robot"]),
  ).toEqual([{ partition: REPO_PARTITION, target: '["pull",7]' }]);
  expect(plans.find((line) => /^(SEARCH|SCAN) i\s/.test(line))).toMatch(
    /^SEARCH i .*\(p=\? AND item=\?\)/,
  );
  expect(
    plans.find((line) => /^(SEARCH|SCAN) source_item\s/.test(line)),
  ).toMatch(/^SEARCH source_item .*\(p=\? AND item>\? AND item<\?\)/);
  plans.length = 0;
  expect(polls.pullsToRead(REPO_PARTITION, "example/project", nowMs)).toEqual(
    [],
  );
  expect(plans).toContain("SCAN CONSTANT ROW");
  expect(plans.some((line) => /^(SEARCH|SCAN) source_item\s/.test(line))).toBe(
    false,
  );
  const emptyAuthors = db
    .all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN ${authoredNumbers(REPO_PARTITION, [])}`,
    )
    .map(({ detail }) => detail);
  expect(emptyAuthors).toEqual(["SCAN CONSTANT ROW"]);
});
