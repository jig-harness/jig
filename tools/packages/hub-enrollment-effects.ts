// Scope: one launch that a test brings to the point where its host would start
// it. It asserts without the test runner, because the formal replay uses it.
import { strict as assert } from "node:assert";

import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  canonicalDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  assignment,
  branch,
  observation,
  trusted,
} from "../design/hub-storage-fixture.ts";
import { chainLink } from "../design/hub-storage-recovery-fixture.ts";

/** Offer, claim and reserve one launch, and return what would start it. */
export async function reserveLaunch(
  hub: RecoveredHubStorage,
  host: { hostId: string; boot: string; grantRevision: number },
  nowMs: number,
  id: string,
  instanceId = "hub",
) {
  const runner = { ...host, nowMs };
  const accepted = (result: { ok: boolean }) =>
    assert(result.ok, JSON.stringify(result));
  accepted(
    await hub.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation: { ...observation, itemId: id },
    }),
  );
  const input = hub.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  assert(input);
  accepted(await hub.applySourceInvalidation(input));
  accepted(await hub.confirmSourceInvalidation(input, nowMs));
  const target = { ...branch, ref: `refs/heads/${id}` };
  accepted(
    await hub.recordWorkOffer({
      ...runner,
      workId: id,
      offerId: id,
      target: id,
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: nowMs + 500,
      targets: [target, { ...assignment, itemId: id }],
      inputs: [input],
    }),
  );
  const claim = {
    ...runner,
    workId: id,
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    authorityGeneration: 1,
    id: `claim-${id}`,
    offerId: id,
    leaseId: `lease-${id}`,
    expiresAtMs: nowMs + 900,
  };
  accepted(await hub.claimWork(claim));
  const journal = {
    instanceId,
    hostId: host.hostId,
    incarnation: host.boot,
  };
  const genesis = journalGenesis(journal);
  const effect = {
    effectKind: "launch",
    workId: id,
    attempt: 1,
    target: {
      workflow: "pickup",
      model: "local",
      workspaceDigest: genesis,
      bindingAuthorityGeneration: 1,
    },
  } as const;
  const reservationId = canonicalDigest(id).slice(-32);
  accepted(
    await hub.reserveEffect({
      ...claim,
      ...effect,
      id: `reserve-${id}`,
      reservationId,
      effectDigest: canonicalDigest(effect),
      exclusiveTargets: [target],
      evidenceDeadlineAtMs: nowMs + 890,
    }),
  );
  const invocationId = canonicalDigest(reservationId).slice(-32);
  const pending = chainLink(
    1,
    genesis,
    "consume-pending",
    reservationId,
    invocationId,
  );
  return {
    ...claim,
    id: `consume-${id}`,
    attempt: 1,
    reservationId,
    invocationId,
    journalTipSeq: pending.seq,
    journalTipDigest: pending.entryDigest,
    anchorExtension: [pending],
  };
}
