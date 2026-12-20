import { expect } from "bun:test";
import {
  canonicalDigest,
  journalGenesis,
  journalLinkDigest,
  type JournalLinkFields,
} from "../../packages/hub/src/storage/burn.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import * as storage from "../../packages/hub/src/storage/index.ts";
import {
  assignment,
  branch,
  fixture,
  grant,
  host,
  observation,
  trusted,
} from "./hub-storage-fixture.ts";
import { openLocalRecoveryAnchor } from "../packages/recovery-log/local-anchor.ts";
import { join } from "node:path";
import { strict as assert } from "node:assert";

export const initial = {
  instanceId: "sample",
  coordinatorFenceToken: 1,
  recoveryEpoch: 0,
};

export function recoveryFixture() {
  const f = fixture();
  const path = join(f.dir, "anchor.sqlite");
  const anchor = openLocalRecoveryAnchor(path, {
    instanceId: initial.instanceId,
    partitions: f.db
      .query<{ p: string }, []>("SELECT p FROM partition_head")
      .all()
      .map(({ p }) => p),
  });
  return {
    ...f,
    anchor,
    [Symbol.dispose]() {
      anchor[Symbol.dispose]();
      f[Symbol.dispose]();
    },
  };
}

export async function offerToRunner(
  hub: storage.RecoveredHubStorage,
  runner = host,
) {
  const accepted = { ok: true, changed: true } as const;
  expect(
    await hub.recordDirectoryGrant({ ...grant, subject: runner.hostId }),
  ).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({
      subject: runner.hostId,
      revision: grant.revision,
      destination: "work",
    }),
  ).toEqual(accepted);
  expect(
    await hub.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation,
    }),
  ).toEqual(accepted);
  const input = hub.nextSourceInvalidation(
    storage.trackerPartition(observation.sourceInstanceId),
  );
  assert(input, "Missing test source invalidation");
  expect(await hub.applySourceInvalidation(input)).toEqual(accepted);
  expect(await hub.confirmSourceInvalidation(input, 110)).toEqual(accepted);
  expect(
    await hub.recordWorkOffer({
      ...runner,
      workId: "work-order",
      offerId: "offer",
      target: "target",
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: 500,
      targets: [branch, assignment],
      inputs: [input],
    }),
  ).toEqual(accepted);
  return {
    ...runner,
    workId: "work-order",
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    authorityGeneration: 1,
    id: "wire",
    idempotencyKey: "claim",
    offerId: "offer",
    leaseId: "lease",
    expiresAtMs: 900,
  };
}

export const runner = { ...host, hostId: "1".repeat(32) };
export const reservationId = "a".repeat(32);
export const invocationId = "b".repeat(32);
export const journal = {
  instanceId: initial.instanceId,
  hostId: runner.hostId,
  incarnation: runner.boot,
};
export const target = {
  workflow: "pickup",
  model: "local",
  workspaceDigest: journalGenesis(journal),
  bindingAuthorityGeneration: 1,
} as const;

export async function reserveLaunch(hub: storage.RecoveredHubStorage) {
  const claim = await offerToRunner(hub, runner);
  expect(await hub.claimWork(claim)).toMatchObject({ ok: true, changed: true });
  const effect = {
    effectKind: "launch",
    workId: claim.workId,
    attempt: 1,
    target,
  } as const;
  expect(
    await hub.reserveEffect({
      ...claim,
      ...effect,
      id: "reserve",
      idempotencyKey: "reserve-key",
      reservationId,
      effectDigest: canonicalDigest(effect),
      exclusiveTargets: [branch],
      evidenceDeadlineAtMs: 890,
    }),
  ).toMatchObject({ ok: true, changed: true });
  const pending = chainLink(1, journalGenesis(journal), "consume-pending");
  return {
    ...claim,
    id: "consume",
    attempt: 1,
    reservationId,
    invocationId,
    journalTipSeq: pending.seq,
    journalTipDigest: pending.entryDigest,
    anchorExtension: [pending],
  };
}

export function chainLink(
  seq: number,
  prevDigest: string,
  entryKind: JournalLinkFields["entryKind"],
  reservation = reservationId,
  invocation = invocationId,
) {
  const fields = {
    seq,
    prevDigest,
    entryKind,
    reservationId: reservation,
    invocationId: invocation,
    recordedAtMs: 200 + seq,
  };
  return { ...fields, entryDigest: journalLinkDigest(fields) };
}

export type Fixture = ReturnType<typeof recoveryFixture>;

export async function open(
  f: Fixture,
  options: Partial<storage.HubRecoveryOptions> = {},
) {
  const result = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => 220,
    ...options,
  });
  if (!result.ok) assert.fail(result.code);
  return result.value;
}

/** Hold each append until the test lets it reach the independent log. */
export function heldLog(f: Fixture) {
  let arrived = Promise.withResolvers<void>();
  let resume: PromiseWithResolvers<void> | undefined;
  const log: HostedRecoveryLog = {
    ...f.anchor,
    async append(input) {
      arrived.resolve();
      await resume?.promise;
      return f.anchor.append(input);
    },
  };
  return {
    log,
    hold() {
      arrived = Promise.withResolvers<void>();
      resume = Promise.withResolvers<void>();
      return { arrived: arrived.promise, release: resume.resolve };
    },
  };
}

export function hold(requestId: string) {
  return {
    action: "hold",
    requestId,
    actor: "operator",
    revision: 1,
    target: "unrelated",
  } as const;
}
