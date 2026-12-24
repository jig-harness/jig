// Scope: the lease of a tracker assignment belongs to one source instance when
// its stored key names the instance, and a lease or an offer stored in either
// form counts, whichever form the Hub is set to write.
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  type HubStorage,
  openHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import { canonicalDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  accepted,
  assignment,
  claimInput,
  fixture,
  grant,
  offer,
  propagate,
  sourcePosition,
} from "./hub-storage-fixture.ts";
import {
  open,
  otherEffect,
  recoveryFixture,
  reserveLaunch,
} from "./hub-storage-recovery-fixture.ts";

const EARLIER = JSON.stringify([assignment.workspaceId, assignment.itemId]);
const NAMED = JSON.stringify([
  assignment.sourceInstanceId,
  assignment.workspaceId,
  assignment.itemId,
]);
const named = (f: ReturnType<typeof fixture>) => ({
  ...f.config,
  sourceInstanceClaimKeys: true,
});
const conflict = { ok: false, code: "exclusive-target-conflict" } as const;

function ready(store: HubStorage) {
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  return sourcePosition(store);
}

const leases = (db: Database) =>
  db
    .query("SELECT resource_id,work_id FROM exclusive_target ORDER BY work_id")
    .values();

test("two source instances with the same workspace and item get separate leases", () => {
  using f = fixture();
  using store = openHubStorage(named(f));
  const position = ready(store);
  const other = { ...assignment, sourceInstanceId: "fake.site" };
  expect(offer(store, "a", position, assignment)).toEqual(accepted);
  expect(offer(store, "b", position, other)).toEqual(accepted);
  expect(offer(store, "c", position, other)).toEqual(accepted);
  expect(store.claimWork(claimInput("a"))).toEqual(accepted);
  expect(store.claimWork(claimInput("b"))).toEqual(accepted);
  // Within one instance the item still has one lease.
  expect(store.claimWork(claimInput("c"))).toEqual(conflict);
  expect(leases(f.db)).toEqual([
    [NAMED, "a"],
    [JSON.stringify(["fake.site", "workspace", "item"]), "b"],
  ]);
});

test("a lease stored under the earlier key blocks a second claim until it ends", () => {
  using f = fixture();
  using store = openHubStorage(named(f));
  const position = ready(store);
  expect(offer(store, "a", position, assignment)).toEqual(accepted);
  expect(offer(store, "b", position, assignment)).toEqual(accepted);
  expect(store.claimWork(claimInput("a"))).toEqual(accepted);
  f.db.run("UPDATE exclusive_target SET resource_id=?", [EARLIER]);

  expect(store.claimWork(claimInput("b"))).toEqual(conflict);
  expect(leases(f.db)).toEqual([[EARLIER, "a"]]);

  f.db.run("DELETE FROM exclusive_target");
  expect(store.claimWork(claimInput("b"))).toEqual(accepted);
  expect(leases(f.db)).toEqual([[NAMED, "b"]]);
});

test("an attempt that claimed under the earlier key still reserves its assignment", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  f.db.run(
    "UPDATE exclusive_target SET resource_id=? WHERE resource_kind='tracker-assignment'",
    [EARLIER],
  );
  const { workId, attempt } = consume;
  const effect = { ...otherEffect, workId, attempt } as const;
  const reservationId = "c".repeat(32);
  expect(
    await hub.reserveEffect({
      ...consume,
      ...effect,
      id: "reserve-second",
      idempotencyKey: "reserve-second",
      reservationId,
      effectDigest: canonicalDigest(effect),
      exclusiveTargets: [assignment],
      evidenceDeadlineAtMs: 890,
    }),
  ).toMatchObject(accepted);
  expect(
    f.db
      .query(
        "SELECT resource_id,reservation FROM exclusive_target WHERE resource_kind='tracker-assignment'",
      )
      .values(),
  ).toEqual([[EARLIER, reservationId]]);
});

const offered = (db: Database) =>
  db
    .query(
      `SELECT json_extract(t.value,'$.id') FROM offer, json_each(offer.payload,'$.targets') AS t
        ORDER BY offer.work_id`,
    )
    .values();

test("without the setting an offer and its lease leave out the source instance", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const position = ready(store);
  expect(offer(store, "a", position, assignment)).toEqual(accepted);
  expect(offer(store, "b", position, assignment)).toEqual(accepted);
  expect(offered(f.db)).toEqual([[EARLIER], [EARLIER]]);
  expect(store.claimWork(claimInput("a"))).toEqual(accepted);
  expect(store.claimWork(claimInput("b"))).toEqual(conflict);
  expect(leases(f.db)).toEqual([[EARLIER, "a"]]);
});

test("offers and leases stored with the source instance count after the setting is off", () => {
  using f = fixture();
  {
    using store = openHubStorage(named(f));
    const position = ready(store);
    expect(offer(store, "a", position, assignment)).toEqual(accepted);
    expect(offer(store, "b", position, assignment)).toEqual(accepted);
    expect(store.claimWork(claimInput("a"))).toEqual(accepted);
  }
  expect(offered(f.db)).toEqual([[NAMED], [NAMED]]);
  expect(leases(f.db)).toEqual([[NAMED, "a"]]);

  using store = openHubStorage(f.config);
  expect(store.claimWork(claimInput("b"))).toEqual(conflict);
  f.db.run("DELETE FROM exclusive_target");
  expect(store.claimWork(claimInput("b"))).toEqual(accepted);
  expect(leases(f.db)).toEqual([[EARLIER, "b"]]);
});
