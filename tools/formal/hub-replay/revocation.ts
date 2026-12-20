// An enrolled host can own more than one target. Replay the Lean model
// across both targets through the same administrative decision.
import { strict as assert } from "node:assert";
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
  assert.deepEqual(states(), trace.initial);
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  assert.deepEqual(states(), trace.revoked);
  await hub.restart();
  assert.deepEqual(states(), trace.revoked);
  const common = {
    operatorId: "operator",
    reason: "host revoked",
    externalCheckSummary: "checked the runtime journal",
  };
  await hub.admin.resolveEffect({
    ...common,
    reservationId: reserved.reservationId,
    decision: "absent",
    senderExclusionProof: "host fenced",
    destinationExclusionProof: "runtime closed",
  });
  assert.deepEqual(states(), trace.firstResolved);
  await hub.admin.resolveEffect({
    ...common,
    reservationId: started.reservationId,
    invocationId: started.invocationId,
    decision: "applied",
    appliedEvidence: {
      proofKind: "runtime-exit",
      targetRef: "started",
      observedAtMs: scratch.clock.now(),
    },
  });
  assert.deepEqual(states(), trace.bothResolved);
  return [];
}
