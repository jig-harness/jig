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
  for (const [index, effect] of [started, reserved].entries()) {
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
    expect(locks()).toEqual(
      [started, reserved]
        .slice(index + 1)
        .map(({ reservationId }) => reservationId),
    );
  }
  expect(locks()).toEqual([]);
  expect(hub.hub.quarantine().active).toBe(false);
  expect(hub.admin.escalatedEffects()).toEqual([]);
});

test("a repeated admin revoke escalates a reservation left open by a leave, across restore", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const { hostId, incarnation: boot, grantRevision } = await host.join();
  await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const { reservationId } = await reserveLaunch(
    hub.hub,
    { hostId, boot, grantRevision },
    scratch.clock.now(),
    "reserved",
  );
  const image = `${hub.config.databasePath}.backup`;
  {
    using db = new Database(hub.config.databasePath);
    db.query("VACUUM INTO ?").run(image);
  }
  // A host's leave records a revocation and leaves its unused reservation open.
  await host.leave("operator-leave");
  expect(hub.hub.effectStatus(reservationId)?.state).toBe("reserved");
  // Repeating the revocation as the administrator escalates the reservation.
  expect(
    await hub.admin.revokeHost({ hostId, actor: "operator" }),
  ).toMatchObject({ hostId, alreadyRevoked: true });
  expect(hub.hub.effectStatus(reservationId)?.state).toBe("escalated");
  // The history replays over a backup taken before the leave.
  await hub.restart(0, "restore", () => {
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(hub.config.databasePath + suffix, { force: true });
    copyFileSync(image, hub.config.databasePath);
  });
  expect(hub.hub.effectStatus(reservationId)?.state).toBe("escalated");
  expect(hub.admin.escalatedEffects()).toMatchObject([
    { reservationId, invocationId: null, hostId, cause: "host-revoked" },
  ]);
});
