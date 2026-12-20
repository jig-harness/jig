import { copyFileSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { observation } from "../design/hub-storage-fixture.ts";
import { reserveLaunch } from "./hub-enrollment-effects.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";

test("revoking a missing host keeps its restored effects locked for the administrator", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const {
    hostId,
    incarnation: boot,
    grantRevision,
  } = await openHost(scratch, hub).join();
  await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const reserve = (id: string) =>
    reserveLaunch(
      hub.hub,
      { hostId, boot, grantRevision },
      scratch.clock.now(),
      id,
    );
  const started = await reserve("started");
  expect(await hub.hub.consumeEffect(started)).toMatchObject({ ok: true });
  const reserved = await reserve("reserved");
  await hub.restart(0, "restore");
  scratch.advance(360_001);
  expect(hub.hub.quarantine().active).toBe(true);
  const image = `${hub.config.databasePath}.backup`;
  {
    using db = new Database(hub.config.databasePath);
    db.query("VACUUM INTO ?").run(image);
  }
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  expect(
    [started, reserved].map(
      ({ reservationId }) => hub.hub.effectStatus(reservationId)?.state,
    ),
  ).toEqual(["escalated", "escalated"]);
  expect(hub.hub.quarantine().active).toBe(true);
  // Restore from before the decision. Only the recovery log has the revocation.
  await hub.restart(0, "restore", () => {
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(hub.config.databasePath + suffix, { force: true });
    copyFileSync(image, hub.config.databasePath);
  });
  scratch.advance(360_001);
  expect(hub.hub.quarantine().active).toBe(true);
  using db = new Database(hub.config.databasePath);
  const locks = () =>
    db
      .query(
        "SELECT reservation FROM exclusive_target WHERE reservation IS NOT NULL",
      )
      .values()
      .flat();
  expect(locks().sort()).toEqual(
    [started.reservationId, reserved.reservationId].sort(),
  );
  expect(hub.admin.escalatedEffects()).toHaveLength(2);
  const resolution = {
    operatorId: "operator",
    decision: "absent",
    reason: "host revoked",
    externalCheckSummary: "checked runtime",
    senderExclusionProof: "host fenced",
    destinationExclusionProof: "runtime closed",
  } as const;
  for (const effect of [started, reserved]) {
    const invocationId = effect === started ? effect.invocationId : null;
    const { reservationId } = effect;
    expect(hub.admin.escalatedEffects()).toContainEqual(
      expect.objectContaining({
        reservationId,
        invocationId,
        hostId,
        cause: "host-revoked",
      }),
    );
    expect(hub.hub.quarantine().active).toBe(true);
    await hub.admin.resolveEffect({
      ...resolution,
      reservationId,
      ...(invocationId ? { invocationId } : {}),
    });
    expect(locks()).not.toContain(reservationId);
  }
  expect(hub.hub.quarantine().active).toBe(false);
  expect(hub.admin.escalatedEffects()).toEqual([]);
});

test("a repeated revoke escalates a reservation left open by an earlier revocation", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const {
    hostId,
    incarnation: boot,
    grantRevision,
  } = await openHost(scratch, hub).join();
  await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const { reservationId } = await reserveLaunch(
    hub.hub,
    { hostId, boot, grantRevision },
    scratch.clock.now(),
    "reserved",
  );
  const revoke = () => hub.admin.revokeHost({ hostId, actor: "operator" });
  await revoke();
  // Reproduce a database in which revocation left the reservation open.
  using db = new Database(hub.config.databasePath);
  db.run(
    "UPDATE effect SET status='reserved', evidence='{}' WHERE reservation=?",
    [reservationId],
  );
  await revoke();
  expect(hub.hub.effectStatus(reservationId)?.state).toBe("escalated");
});
