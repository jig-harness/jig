import { expect } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  burnAttestationBytes,
  canonicalDigest,
  journalGenesis,
  journalLinkDigest,
  type JournalLinkFields,
} from "../../packages/protocol/src/effect-journal.ts";
import type { LocalBurnAttestation } from "../../packages/protocol/src/contract/entry.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryFence,
} from "../../packages/hub/src/recovery-log/port.ts";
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

/** The separate writer must load, recover both SQLite stores and append before
 * acknowledging. CI exceeded 5 s; a loaded run with a 5.2 s startup stall
 * exercises the same acknowledgement and cleanup path. */
export const CONFIRMED_APPEND_WAIT_MS = 10_000;

export const initial = {
  instanceId: "sample",
  coordinatorFenceToken: 1,
  recoveryEpoch: 0,
};

export function recoveryFixture(scratchRoot?: string) {
  const f = fixture(scratchRoot);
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

/** `lifetimeMs` keeps the grant, offer and lease alive for a test that runs
 * the Hub clock past the defaults. */
export async function offerToRunner(
  hub: storage.RecoveredHubStorage,
  runner = host,
  lifetimeMs?: number,
  workId = "work-order",
  details: Pick<storage.WorkOffer, "ownerDuty"> = {},
) {
  const accepted = { ok: true, changed: true } as const;
  expect(
    await hub.recordDirectoryGrant({
      ...grant,
      subject: runner.hostId,
      ...(lifetimeMs === undefined ? {} : { expiresAtMs: lifetimeMs }),
    }),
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
      workId,
      offerId: "offer",
      target: "target",
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: lifetimeMs ?? 500,
      targets: [branch, assignment],
      inputs: [input],
      ...details,
    }),
  ).toEqual(accepted);
  return {
    ...runner,
    workId,
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    authorityGeneration: 1,
    id: "wire",
    idempotencyKey: "claim",
    offerId: "offer",
    leaseId: "lease",
    expiresAtMs: lifetimeMs ?? 900,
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

/** An effect that one attempt may have under way beside its launch. */
export const otherEffect = {
  effectKind: "forge.write",
  target: {
    action: "comment",
    repo: "owner/repo",
    prNumber: 1,
    bodyDigest: target.workspaceDigest,
    bindingAuthorityGeneration: 1,
  },
} as const;

export async function reserveLaunch(
  hub: storage.RecoveredHubStorage,
  lifetimeMs?: number,
) {
  const claim = await offerToRunner(hub, runner, lifetimeMs);
  expect(await hub.claimWork(claim)).toMatchObject({ ok: true, changed: true });
  return await reserveClaimed(hub, claim, lifetimeMs);
}

/** Reserve the launch effect of a claimed work order. */
export async function reserveClaimed(
  hub: storage.RecoveredHubStorage,
  claim: Awaited<ReturnType<typeof offerToRunner>>,
  lifetimeMs?: number,
) {
  const effect = {
    effectKind: "launch",
    workId: claim.workId,
    attempt: 1,
    target: {
      ...target,
      bindingAuthorityGeneration: claim.authorityGeneration,
    },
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
      evidenceDeadlineAtMs: lifetimeMs === undefined ? 890 : lifetimeMs - 10,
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

export const key = generateKeyPairSync("ed25519");

export type Link = ReturnType<typeof chainLink>;

/** Attest that `chain` burns the invocation, seen from the `signed` tip. */
export function attest(base: Link, burned: Link, chain: Link[], signed = base) {
  const tip = chain.at(-1) ?? burned;
  const fields: Omit<LocalBurnAttestation, "signature"> = {
    kind: "local-burn-attestation",
    ...journal,
    reservationId: burned.reservationId,
    invocationId: burned.invocationId,
    baseAnchorSeq: base.seq,
    baseAnchorDigest: base.entryDigest,
    anchoredTipSeq: signed.seq,
    anchoredTipDigest: signed.entryDigest,
    journalSeq: burned.seq,
    journalPrevDigest: burned.prevDigest,
    checkpointKind: "os-monotonic-counter",
    checkpointSeq: tip.seq,
    checkpointTipDigest: tip.entryDigest,
    chainProof: chain,
    burnedAtMs: burned.recordedAtMs,
  };
  const signature = sign(null, burnAttestationBytes(fields), key.privateKey);
  return { ...fields, signature: signature.toString("base64url") };
}

export function burnProof(pending: Link) {
  const burned = chainLink(2, pending.entryDigest, "burned-unused");
  return { burned, proof: attest(pending, burned, [burned]) };
}

export function consumeLink(
  consume: Awaited<ReturnType<typeof reserveLaunch>>,
) {
  const link = consume.anchorExtension[0];
  if (!link) throw new Error("Missing consume-pending link");
  return link;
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

/** Every image in the recovery log of the rows that hold these words. */
export async function imagesOf(
  f: Fixture,
  fence: RecoveryFence,
  partition: string,
  words: readonly string[],
) {
  const tail = await f.anchor.readTail({
    ...fence,
    partition,
    localHead: EMPTY_RECOVERY_CHECKPOINT,
  });
  assert(tail.ok, "expected the whole log");
  const decoder = new TextDecoder();
  return tail.value.entries
    .map(({ payload }) => decoder.decode(payload))
    .flatMap((text): unknown[] => {
      const changes: unknown = JSON.parse(text);
      assert(Array.isArray(changes), "expected a list of changes");
      return changes;
    })
    .map((change) => JSON.stringify(change))
    .filter((change) => words.every((word) => change.includes(word)));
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
