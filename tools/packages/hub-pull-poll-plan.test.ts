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

test("the pull poll seeks closed readiness history and latest coverage gap by full key without ANALYZE", () => {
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
  const nowMs = 10_000_000;
  const hourMs = 3_600_000;
  const insertClosedPull = (
    number: number,
    lastReadMs: number,
    gaps: readonly Record<string, unknown>[],
  ) => {
    const target = JSON.stringify(["pull", number]);
    db.run(sql`INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
      family_revision,evidence_rev,presence,author,closed_ms) VALUES
      (${REPO_PARTITION},${target},'pull','closed','example/project',${number},'{}',1,'{}','alice',${lastReadMs})`);
    db.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body) VALUES
      (${REPO_PARTITION},'pull-takeover',${target},1,${target},${lastReadMs - 60_000},'{"version":1,"active":true}')`);
    for (let revision = 1; revision <= 3; revision += 1) {
      const occurred = lastReadMs - (3 - revision) * 60_000;
      db.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body) VALUES
        (${REPO_PARTITION},'pull-readiness',${target},${revision},${target},${occurred},
        '{"version":1,"verdict":{"reasons":[],"checks":"passed"}}')`);
    }
    for (const [index, gap] of gaps.entries()) {
      db.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body) VALUES
        (${REPO_PARTITION},'coverage-gap',${target},${index + 1},${target},${lastReadMs + index},
        ${JSON.stringify({ version: 1, ...gap })})`);
    }
  };
  // #7: closed, last read > 1 h ago, latest coverage-gap closed -> due.
  insertClosedPull(7, nowMs - 2 * hourMs, [
    { status: "open", holdUntilAtMs: nowMs + hourMs, watermark: 0 },
    { status: "closed", holdUntilAtMs: null, watermark: 0 },
  ]);
  // #8: closed, last read < 1 h ago -> not due.
  insertClosedPull(8, nowMs - 600_000, []);
  // #9: closed, last read > 1 h ago, latest coverage-gap still open -> held.
  insertClosedPull(9, nowMs - 2 * hourMs, [
    { status: "open", holdUntilAtMs: nowMs + hourMs, watermark: 0 },
  ]);

  const polls = pullReadinessOperations(queries);
  expect(
    polls.capturePullsToRead(REPO_PARTITION, "example/project", nowMs),
  ).toEqual([
    { partition: REPO_PARTITION, target: '["pull",7]', watermark: 0 },
  ]);

  const afterOuter = plans.slice(plans.indexOf("SCAN o"));
  expect(afterOuter.find((line) => line.includes("by_binding"))).toMatch(
    /USING COVERING INDEX by_binding \(p=\? AND family=\? AND binding=\?\)/,
  );
  expect(afterOuter.find((line) => /^(SEARCH|SCAN) gap\s/.test(line))).toMatch(
    /^SEARCH gap .*\(p=\? AND family=\? AND entity=\? AND revision=\?\)/,
  );
});
