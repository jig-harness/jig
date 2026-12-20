import { strict as assert } from "node:assert";

import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  journalLinkDigest,
  canonicalDigest,
  journalGenesis,
} from "../../packages/hub/src/storage/burn.ts";
const observation = {
  sourceInstanceId: "tracker",
  sourceRevision: 1,
  observedAtMs: 100,
  state: "open",
} as const;
const trusted = { trust: "trusted", coverage: "complete" } as const;
const branch = {
  kind: "branch",
  sourceInstanceId: "forge",
  repositoryId: "repository",
} as const;
const assignment = {
  kind: "tracker-assignment",
  sourceInstanceId: "tracker",
  workspaceId: "workspace",
} as const;
/** Offer, claim and reserve one launch, and return what would start it. */
export async function reserveLaunch(
  hub: RecoveredHubStorage,
  host: { hostId: string; boot: string; grantRevision: number },
  nowMs: number,
  id: string,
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
    instanceId: "hub",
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
  const fields = {
    seq: 1,
    prevDigest: genesis,
    entryKind: "consume-pending",
    reservationId,
    invocationId,
    recordedAtMs: 201,
  } as const;
  const pending = { ...fields, entryDigest: journalLinkDigest(fields) };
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
