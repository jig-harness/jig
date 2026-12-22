import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { blockingControls } from "../../packages/hub/src/storage/controls-in-force.ts";
import { offerOperations } from "../../packages/hub/src/storage/offers.ts";
import { pickupOperations } from "../../packages/hub/src/storage/pickups.ts";
import { roundOfferOperations } from "../../packages/hub/src/storage/round-offers.ts";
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

test("dispatch retries qualify offers before reading their feed events", () => {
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
  const offer = plans.findIndex((line) => /^(SEARCH|SCAN) o\s/.test(line));
  const event = plans.findIndex((line) => /^(SEARCH|SCAN) s\s/.test(line));
  expect(offer).toBeGreaterThanOrEqual(0);
  expect(event).toBeGreaterThan(offer);
});
