// An enrolled host can own more than one target. Replay the Lean model
// across both targets through the same administrative decision. Compare the
// remaining target locks, the durable disposition and the operator evidence.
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
  const effect = (reservationId: string) => {
    using db = new Database(hub.config.databasePath, { readonly: true });
    return db
      .query<
        { status: string; escalation_cause: string | null; evidence: string },
        [string]
      >(
        "SELECT status,escalation_cause,evidence FROM effect WHERE reservation=?",
      )
      .get(reservationId);
  };
  const common = {
    operatorId: "operator",
    reason: "host revoked",
    externalCheckSummary: "checked the runtime journal",
  };
  const disposition = async (reservationId: string) => {
    const row = effect(reservationId);
    assert(row, `no effect for ${reservationId}`);
    const stored = JSON.parse(row.evidence) as {
      operatorDecision?: {
        decision?: string;
        evidenceRevision?: number;
        evidenceDigest?: string;
        proofKind?: string;
      };
      reason?: unknown;
      externalCheckSummary?: unknown;
    };
    const binding = stored.operatorDecision;
    assert(binding, "the decision binding is missing");
    assert.equal(stored.reason, undefined, "free text stayed in the row");
    assert.equal(stored.externalCheckSummary, undefined);
    const revision = binding.evidenceRevision;
    assert(typeof revision === "number");
    const read = await hub.hub.readEffectEvidence(reservationId, revision);
    assert(read.ok && read.value, `no evidence for ${reservationId}`);
    const evidence = JSON.parse(new TextDecoder().decode(read.value)) as {
      decision?: string;
      reason?: string;
    };
    assert.equal(evidence.decision, binding.decision);
    assert.equal(evidence.reason, common.reason);
    return { status: row.status, cause: row.escalation_cause, binding };
  };
  const both = [reserved.reservationId, started.reservationId].sort();
  assert.deepEqual(states(), trace.initial);
  assert.deepEqual(locks(), both);
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  assert.deepEqual(states(), trace.revoked);
  assert.deepEqual(locks(), both);
  for (const { reservationId } of [reserved, started]) {
    const row = effect(reservationId);
    assert.equal(row?.status, "escalated");
    assert.equal(row?.escalation_cause, "host-revoked");
  }
  await hub.restart();
  assert.deepEqual(states(), trace.revoked);
  assert.deepEqual(locks(), both);
  await hub.admin.resolveEffect({
    ...common,
    reservationId: reserved.reservationId,
    decision: "absent",
    senderExclusionProof: "host fenced",
    destinationExclusionProof: "runtime closed",
  });
  assert.deepEqual(states(), trace.firstResolved);
  assert.deepEqual(locks(), [started.reservationId]);
  const first = await disposition(reserved.reservationId);
  assert.equal(first.status, "operator-resolved");
  assert.equal(first.cause, "host-revoked");
  assert.equal(first.binding.decision, "absent");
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
  assert.deepEqual(locks(), []);
  const second = await disposition(started.reservationId);
  assert.equal(second.status, "operator-resolved");
  assert.equal(second.cause, "host-revoked");
  assert.equal(second.binding.decision, "applied");
  assert.equal(second.binding.proofKind, "runtime-exit");
  return [];
}
