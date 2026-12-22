// Scope: what a revocation does with the effects its host left open, up to the
// owner's decision on each, also across a restore.
import { copyFileSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { effectCommands } from "../../packages/hub/src/program/effect-commands.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { observation } from "../design/hub-storage-fixture.ts";
import { reserveLaunch } from "./hub-enrollment-effects.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
} from "./hub-enrollment-fixture.ts";

/** A Hub and its host, with what the owner does on the server. */
async function enrolled() {
  const scratch = enrollmentScratch();
  const hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const { hostId, incarnation: boot, grantRevision } = await host.join();
  await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const image = `${hub.config.databasePath}.backup`;
  return {
    scratch,
    hub,
    host,
    hostId,
    reserve: (id: string) =>
      reserveLaunch(
        hub.hub,
        { hostId, boot, grantRevision },
        scratch.clock.now(),
        id,
      ),
    state: (reservationId: string) =>
      hub.hub.effectStatus(reservationId)?.state,
    revoke: () => hub.admin.revokeHost({ hostId, actor: "owner" }),
    resolve: (input: Record<string, unknown> = {}) =>
      effectCommands["resolve-effect"](hub.admin, { actor: "owner", ...input }),
    /** The effects that still hold a target. */
    holding() {
      using db = new Database(hub.config.databasePath, { readonly: true });
      return db
        .query(
          "SELECT DISTINCT reservation FROM exclusive_target WHERE reservation IS NOT NULL",
        )
        .values()
        .flat();
    },
    copy() {
      using db = new Database(hub.config.databasePath);
      db.query("VACUUM INTO ?").run(image);
    },
    /** Put the copy back, so only the recovery log has what followed it. */
    restoreCopy: () =>
      hub.restart(0, "restore", () => {
        for (const suffix of ["", "-wal", "-shm"])
          rmSync(hub.config.databasePath + suffix, { force: true });
        copyFileSync(image, hub.config.databasePath);
      }),
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

const GONE = {
  notApplied: true,
  checked: "The machine is switched off.",
  sender: "Nothing on it can run.",
  destination: "No process of the launch is left.",
};

test("the owner decides what a host left that never returns, and only that reopens a restored Hub", async () => {
  await using on = await enrolled();
  const { hub, scratch } = on;
  const started = await on.reserve("started");
  expect(await hub.hub.consumeEffect(started)).toMatchObject({ ok: true });
  const reserved = await on.reserve("reserved");
  const both = [started.reservationId, reserved.reservationId];
  await hub.restart(0, "restore");
  scratch.advance(360_001);
  expect(hub.hub.quarantine().active).toBe(true);
  on.copy();

  expect(await on.revoke()).toMatchObject({ alreadyRevoked: false });
  expect(both.map(on.state)).toEqual(["escalated", "escalated"]);
  await on.restoreCopy();
  scratch.advance(360_001);
  expect(both.map(on.state)).toEqual(["escalated", "escalated"]);
  expect(on.holding().sort()).toEqual([...both].sort());
  expect(hub.hub.quarantine().active).toBe(true);
  const waiting = { hostRevoked: true, reason: "host-revoked" };
  const shown = await on.resolve();
  expect(shown).toHaveLength(2);
  expect(shown).toContainEqual(
    expect.objectContaining({
      ...waiting,
      reservationId: started.reservationId,
      invocationId: started.invocationId,
    }),
  );
  expect(shown).toContainEqual(
    expect.objectContaining({
      ...waiting,
      reservationId: reserved.reservationId,
      invocationId: null,
    }),
  );

  for (const reservationId of both)
    await expect(
      on.resolve({ reservationId, applied: "7", checked: "It ran." }),
    ).rejects.toThrow(/not applied/);
  await on.resolve({ reservationId: started.reservationId, ...GONE });
  expect(on.holding()).toEqual([reserved.reservationId]);
  // Nothing of a reservation that the Hub never admitted can have happened.
  expect(hub.hub.quarantine().active).toBe(false);
  await on.resolve({ reservationId: reserved.reservationId, ...GONE });
  expect(on.holding()).toEqual([]);
  expect(await on.resolve()).toEqual([]);
  expect(both.map(on.state)).toEqual([
    "operator-resolved",
    "operator-resolved",
  ]);
});

test("revoking a host again escalates what it left open, across a restore", async () => {
  await using on = await enrolled();
  const { reservationId } = await on.reserve("reserved");
  on.copy();
  // A host that leaves hands nothing over by itself.
  await on.host.leave("operator-leave");
  expect(on.state(reservationId)).toBe("reserved");
  for (const _ of [1, 2]) {
    expect(await on.revoke()).toMatchObject({ alreadyRevoked: true });
    expect(on.state(reservationId)).toBe("escalated");
  }
  await on.restoreCopy();
  expect(on.state(reservationId)).toBe("escalated");
  expect(on.holding()).toEqual([reservationId]);
});

test("a launch that its host escalated waits for that host until it is revoked", async () => {
  await using on = await enrolled();
  const launch = await on.reserve("started");
  const { reservationId } = launch;
  expect(await on.hub.hub.consumeEffect(launch)).toMatchObject({ ok: true });
  expect(
    await on.hub.hub.escalateEffect({ ...launch, id: "escalate" }),
  ).toMatchObject({ ok: true });
  await expect(on.resolve({ reservationId, ...GONE })).rejects.toThrow(
    /only its host can prove/,
  );
  // Neither does the storage take it from another caller.
  const { checked, sender, destination } = GONE;
  expect(
    await on.hub.hub.resolveEffect({
      decision: "absent",
      reservationId,
      invocationId: launch.invocationId,
      operatorId: "owner",
      externalCheckSummary: checked,
      senderExclusionProof: sender,
      destinationExclusionProof: destination,
    }),
  ).toMatchObject({ ok: false, code: "reconciliation-proof-invalid" });
  await on.revoke();
  expect(await on.resolve({ reservationId, ...GONE })).toMatchObject({
    state: "operator-resolved",
  });
});

test("the launch start survives escalation, revocation and replay of the owner's settlement", async () => {
  await using on = await enrolled();
  const launch = await on.reserve("start-to-settlement");
  const { reservationId, invocationId } = launch;
  const startedAtMs = on.scratch.clock.now();
  const evidence = () => {
    using db = new Database(on.hub.config.databasePath, { readonly: true });
    const row = db
      .query<{ evidence: string }, [string]>(
        "SELECT evidence FROM effect WHERE reservation = ?",
      )
      .get(reservationId);
    return JSON.parse(row?.evidence ?? "{}");
  };
  expect(await on.hub.hub.consumeEffect(launch)).toMatchObject({ ok: true });
  expect(
    await on.hub.hub.settleEffect(
      { ...launch, id: "started" },
      {
        resolution: "confirmed-applied",
        appliedProof: {
          kind: "launch-started",
          workerRunId: invocationId,
          startedAtMs,
        },
      },
    ),
  ).toMatchObject({ state: "running" });
  on.copy();
  expect(
    await on.hub.hub.escalateEffect({ ...launch, id: "escalate" }),
  ).toMatchObject({ ok: true });
  expect(evidence()).toMatchObject({ startedAtMs });
  await on.revoke();
  expect(evidence()).toMatchObject({ startedAtMs });
  expect(await on.resolve({ reservationId, ...GONE })).toMatchObject({
    state: "operator-resolved",
  });
  expect(evidence()).toMatchObject({ startedAtMs });
  await on.restoreCopy();
  expect(on.state(reservationId)).toBe("operator-resolved");
  expect(evidence()).toMatchObject({ startedAtMs });
  expect(on.holding()).toEqual([]);
});

test("a host that is enrolled again has no say on what it left before its revocation", async () => {
  await using on = await enrolled();
  const launch = await on.reserve("started");
  const { reservationId, invocationId, boot } = launch;
  expect(await on.hub.hub.consumeEffect(launch)).toMatchObject({ ok: true });
  await on.revoke();
  const again = await openHost(on.scratch, on.hub, "again").join(request, {
    rejoinHostId: on.hostId,
  });
  expect(again.hostId).toBe(on.hostId);

  // The same proof settles a launch of an enrollment that goes on.
  const { incarnation, grantRevision } = again;
  const checkedAtMs = on.scratch.clock.now();
  expect(
    await on.hub.hub.settleEffect(
      { ...launch, id: "fenced", boot: incarnation, grantRevision },
      {
        resolution: "confirmed-absent",
        absenceEvidence: {
          kind: "runtime-fence",
          previousIncarnation: boot,
          currentIncarnation: incarnation,
          workerRunId: invocationId,
          runtimeHandleId: `boot:${invocationId}`,
          fenceKind: "cgroup-exited",
          observedProcesses: 0,
          terminalExitObservedAtMs: checkedAtMs,
          checkedAtMs,
        },
      },
    ),
  ).toMatchObject({ ok: false, code: "reconciliation-proof-invalid" });
  expect(on.state(reservationId)).toBe("escalated");
  expect(on.holding()).toEqual([reservationId]);

  // The owner still can, without revoking the host that is back.
  expect(await on.resolve({ reservationId, ...GONE })).toMatchObject({
    state: "operator-resolved",
  });
  expect(on.holding()).toEqual([]);
});
