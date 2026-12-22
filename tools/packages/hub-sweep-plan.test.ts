import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { blockingControls } from "../../packages/hub/src/storage/controls-in-force.ts";
import { offerOperations } from "../../packages/hub/src/storage/offers.ts";
import { pickupOperations } from "../../packages/hub/src/storage/pickups.ts";
import { roundOfferOperations } from "../../packages/hub/src/storage/round-offers.ts";
import { workItemOperations } from "../../packages/hub/src/storage/work-items.ts";
import {
  FORGE,
  openIntakeStorage,
  REPO_ID,
  REPO_PARTITION,
} from "./hub-intake-fixture.ts";
import { ROUND, checked, pullOnHub } from "./hub-rounds-fixture.ts";

function trace(sqlite: Database) {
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
  return { queries, plans };
}

test("pull controls seek the opening effects by their work ID", async () => {
  await using on = await pullOnHub();
  using sqlite = new Database(on.hub.config.databasePath, { readonly: true });
  const { queries, plans } = trace(sqlite);
  expect(
    blockingControls(queries, ROUND, ROUND, on.scratch.clock.now()),
  ).toEqual([]);
  const effects = plans.filter((line) => /^(SEARCH|SCAN) e\s/.test(line));
  expect(effects).toHaveLength(2);
  expect(effects.every((line) => /^SEARCH e .*work_id=\?/.test(line))).toBe(
    true,
  );
});

test("the round sweep reads no CI history for a closed pull", async () => {
  await using on = await pullOnHub();
  await on.read({}, { ...checked("FAILURE"), state: "CLOSED" });
  using sqlite = new Database(on.hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const { queries, plans } = trace(sqlite);
  const rounds = roundOfferOperations(
    async () => ({ ok: false, code: "recovery-paused" }),
    queries,
    on.scratch.clock.now,
    () => false,
  );
  expect(rounds.roundsToOffer(FORGE, String(REPO_ID))).toEqual([]);
  expect(plans.some((line) => /^(SEARCH|SCAN) observation\s/.test(line))).toBe(
    false,
  );
});

test("the pickup sweep starts with the pickup label", () => {
  using on = openIntakeStorage();
  using sqlite = new Database(on.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const { plans, queries } = trace(sqlite);
  pickupOperations(
    async () => ({ ok: false, code: "recovery-paused" }),
    queries,
    () => 1,
  ).pickupWork({
    partition: REPO_PARTITION,
    repositoryIds: [String(REPO_ID)],
    label: "pickup",
    workIdOf: (item) => item,
  });
  const candidates = plans.filter((line) => /^(SEARCH|SCAN) [fi]\s/.test(line));
  expect(candidates[0]).toMatch(
    /^SEARCH f .*\(p=\? AND facet=\? AND value_text=\?\)$/,
  );
});

test("dispatch retries share one feed walk gated on eligible offers", () => {
  using on = openIntakeStorage();
  using sqlite = new Database(on.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const { plans, queries } = trace(sqlite);
  const offers = offerOperations(
    async () => ({ ok: false, code: "recovery-paused" }),
    queries,
    () => 1,
    () => false,
  );
  expect(offers.declinedDispatches()).toEqual([]);
  expect(plans).toContain("MATERIALIZE eligible");
  expect(plans).toContain("SCAN eligible");
  const joins = plans.filter((line) =>
    /^(SEARCH|SCAN) (gate|s|e)(?:\s|$)/.test(line),
  );
  expect(joins).toHaveLength(3);
  expect(joins[0]).toBe("SCAN gate");
  expect(joins[1]).toMatch(/^SEARCH s /);
  expect(joins[2]).toMatch(/^(SEARCH|SCAN) e /);
});

test("a work item looks up the pull opening once for push and viewer reads", async () => {
  await using on = await pullOnHub();
  await on.read({}, checked("FAILURE"));
  using sqlite = new Database(on.hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const db = drizzle(sqlite);
  const dialect = new SQLiteSyncDialect();
  const statements: string[] = [];
  const items = workItemOperations(
    {
      run: db.run.bind(db),
      all<T>(query: SQL): T[] {
        statements.push(dialect.sqlToQuery(query).sql);
        return db.all<T>(query);
      },
    },
    on.scratch.clock.now,
  );
  expect(items.workItem(ROUND, [String(REPO_ID)])?.workId).toBe(ROUND);
  expect(
    statements.filter((statement) =>
      statement.startsWith("SELECT e.work_id,e.attempt_no,"),
    ),
  ).toHaveLength(1);
});
