// An enrolled host can own more than one target. Replay the Lean model
// across both targets through the same administrative decision. Compare the
// states, the targets still held and the recorded decisions.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { trackerPartition } from "../../../packages/hub/src/storage/index.ts";
import { observation } from "../../design/hub-storage-fixture.ts";
import { reserveLaunch } from "../../packages/hub-enrollment-effects.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "../../packages/hub-enrollment-fixture.ts";

export async function replayRevocation(root: string): Promise<string[]> {
  const trace = await Bun.file(
    join(root, "formal/vectors/hub-revocation.json"),
  ).json();
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const {
    hostId,
    incarnation: boot,
    grantRevision,
  } = await openHost(scratch, hub).join();
  assert(
    (await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId)))
      .ok,
  );
  const reserve = (id: string) =>
    reserveLaunch(
      hub.hub,
      { hostId, boot, grantRevision },
      scratch.clock.now(),
      id,
    );
  const started = await reserve("started");
  assert((await hub.hub.consumeEffect(started)).ok);
  const reserved = await reserve("reserved");
  const states = () =>
    [reserved, started].map(
      ({ reservationId }) => hub.hub.effectStatus(reservationId)?.state,
    );
  const locks = () => {
    using db = new Database(hub.config.databasePath, { readonly: true });
    return db
      .query(
        "SELECT reservation FROM exclusive_target WHERE reservation IS NOT NULL ORDER BY reservation",
      )
      .values()
      .flat()
      .sort();
  };
  /** The owner's decision as the row and the independent store hold it. */
  const decided = async ({ reservationId }: { reservationId: string }) => {
    const { reason, operatorDecision } = await hub.admin.effect(reservationId);
    assert.equal(reason, "host-revoked");
    const { decision, statement } = operatorDecision as {
      decision: string;
      statement: { revision: number };
    };
    assert.equal(decision, "absent");
    const words = await hub.hub.readEffectEvidence(
      reservationId,
      statement.revision,
    );
    assert(words.ok && words.value, "the owner's words are missing");
  };
  const decide = ({
    reservationId,
    invocationId,
  }: {
    reservationId: string;
    invocationId: string | null;
  }) =>
    hub.admin.resolveAbsent({
      reservationId,
      invocationId,
      operatorId: "operator",
      externalCheckSummary: "checked the machine",
      senderExclusionProof: "the machine is off",
      destinationExclusionProof: "no process of the launch runs",
    });
  const both = [reserved.reservationId, started.reservationId].sort();
  assert.deepEqual(states(), trace.initial);
  assert.deepEqual(locks(), both);
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  assert.deepEqual(states(), trace.revoked);
  assert.deepEqual(locks(), both);
  await hub.restart();
  assert.deepEqual(states(), trace.revoked);
  assert.deepEqual(locks(), both);
  await decide({ ...reserved, invocationId: null });
  assert.deepEqual(states(), trace.firstResolved);
  assert.deepEqual(locks(), [started.reservationId]);
  await decide(started);
  assert.deepEqual(states(), trace.bothResolved);
  assert.deepEqual(locks(), []);
  await decided(reserved);
  await decided(started);
  return [];
}
