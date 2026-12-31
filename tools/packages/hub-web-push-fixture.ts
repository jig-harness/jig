// Scope: shared fixtures for Hub Web Push end-to-end tests: device key
// generation, RFC 8291 decryption, VAPID key initialization, ready-PR seeding,
// and escalated-effect setup through real Hub storage mutations.
import { expect, spyOn } from "bun:test";
import { strict as assert } from "node:assert";
import {
  createDecipheriv,
  createECDH,
  generateKeyPairSync,
  hkdfSync,
} from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  effectDigest as computeEffectDigest,
  journalLinkDigest,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  parsePushNotificationPayload,
  type PushNotificationPayload,
} from "../../packages/protocol/src/web-push.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  initVapidKeyFile,
  loadOptionalVapidKey,
} from "../../packages/hub/src/push/vapid.ts";
import {
  assignment,
  branch,
  observation,
  trusted,
} from "../design/hub-storage-fixture.ts";
import {
  type enrollmentScratch,
  FRONT_SECRET,
  openHost,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { keepPull, SECRETS, WIDGETS } from "./hub-work-fixture.ts";

export const BOB = "front:bob@example.com";
export const asBob = {
  "x-jig-front-secret": FRONT_SECRET,
  "x-jig-viewer": "Bob@Example.com",
};
export const PUBLIC_DNS = async () => [
  { address: "198.51.100.42", family: 4 as const },
];

export function makeDevice() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const uaPublic = ecdh.getPublicKey();
  const authSecret = Buffer.alloc(16, 0xcd);
  return {
    ecdh,
    uaPublic,
    authSecret,
    keys: {
      p256dh: uaPublic.toString("base64url"),
      auth: authSecret.toString("base64url"),
    },
  };
}

export function decryptPush(
  body: Buffer,
  device: ReturnType<typeof makeDevice>,
): PushNotificationPayload {
  const salt = body.subarray(0, 16);
  const idLen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idLen);
  const rest = body.subarray(21 + idLen);
  const ciphertext = rest.subarray(0, rest.length - 16);
  const tag = rest.subarray(rest.length - 16);
  const shared = device.ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "ascii"),
    device.uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(
    hkdfSync("sha256", shared, device.authSecret, keyInfo, 32),
  );
  const cek = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: aes128gcm\0", "ascii"),
      16,
    ),
  );
  const nonce = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: nonce\0", "ascii"),
      12,
    ),
  );
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  const parsed = parsePushNotificationPayload(
    JSON.parse(padded.subarray(0, end).toString("utf8")),
  );
  assert(parsed);
  return parsed;
}

export function makeVapid(dir: string) {
  const signingKeyFile = join(dir, "hub-signing.pem");
  writeFileSync(
    signingKeyFile,
    generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString(),
    { mode: 0o600 },
  );
  initVapidKeyFile(signingKeyFile);
  const loaded = loadOptionalVapidKey(signingKeyFile);
  assert(loaded);
  return loaded;
}

export function pushOf(hub: TestHub) {
  assert(hub.push);
  return hub.push;
}

/** Holds a send in the waits for the Hub's store that come after the name of the
 * push service is found, where only the sender's last look can stop it. */
export function sendWaits() {
  let isCounting = false;
  return {
    /** To be called when the name is found. */
    found() {
      isCounting = true;
    },
    /** One pass, with `during` in the wait of this number. It says how many
     * waits there were. */
    async passWith(
      hub: TestHub,
      number: number,
      during: () => Promise<unknown> = () => Promise.resolve(),
    ): Promise<number> {
      let waits = 0;
      let acting: Promise<unknown> | undefined;
      isCounting = false;
      const ready = hub.hub.ready.bind(hub.hub);
      const held = spyOn(hub.hub, "ready").mockImplementation(async () => {
        if (isCounting && ++waits === number) {
          isCounting = false;
          acting = during();
          await acting;
        }
        return await ready();
      });
      try {
        await pushOf(hub).flush();
        // A right that ends can end the pass first.
        await acting;
      } finally {
        held.mockRestore();
        isCounting = false;
      }
      return waits;
    },
  };
}

const approvalHistory = new Map<
  string,
  Array<{
    eventId: string;
    revision: number;
    occurredAtMs: number;
    reviewerId: string;
    reviewerKind: "human";
    actorId: string;
    actorKind: "human";
    reviewId: string;
    reviewedHeadSha: string;
    action: "approved";
  }>
>();
let nextApprovalRev = 1;

export async function keepReadyPull(
  hub: Pick<TestHub, "hub"> & {
    readonly config: Pick<TestHub["config"], "databasePath">;
  },
  atMs: number,
  options: {
    readonly prNumber?: number;
    readonly headSha?: string;
    readonly repository?: typeof WIDGETS;
    readonly title?: string;
  } = {},
) {
  const headSha = options.headSha ?? "a".repeat(40);
  const baseSha = "b".repeat(40);
  const prNumber = options.prNumber ?? 7;
  const repo = options.repository ?? WIDGETS;
  const histKey = `${hub.config.databasePath}:${repo.repositoryId}:${prNumber}`;
  const prior = approvalHistory.get(histKey) ?? [];
  const last = prior.at(-1);
  const events =
    last && last.reviewedHeadSha === headSha
      ? prior
      : [
          ...prior,
          {
            eventId: `ev-${nextApprovalRev}`,
            revision: nextApprovalRev,
            occurredAtMs: atMs,
            reviewerId: "reviewer-1",
            reviewerKind: "human" as const,
            actorId: "reviewer-1",
            actorKind: "human" as const,
            reviewId: `rev-${nextApprovalRev++}`,
            reviewedHeadSha: headSha,
            action: "approved" as const,
          },
        ];
  approvalHistory.set(histKey, events);
  await keepPull(
    hub,
    atMs,
    { coverage: "complete", events },
    {
      repository: repo,
      facts: {
        prNumber,
        headSha,
        baseSha,
        isDraft: false,
        unresolvedThreadCount: 0,
        pullLabels: [],
        title: options.title ?? "Secret PR title with ghp_secret123",
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "approved",
          coverage: "complete",
          events,
        },
      },
      readiness: {
        points: [],
        policy: {
          revision: "rev-1",
          requiredChecks: [],
          reviewerApp: null,
          reviewerPattern: null,
          reviewWitness: null,
          holdLabels: [],
        },
        checks: [],
        mergeable: "MERGEABLE",
        mergeState: "CLEAN",
        threadsComplete: true,
        reviewedHead: true,
      },
    },
  );
}

export async function prepareSourceInput(hub: TestHub) {
  const partition = trackerPartition(observation.sourceInstanceId);
  await hub.hub.addPartition(partition);
  await hub.hub.recordSourceObservation({
    ...trusted,
    kind: "tracker",
    observation,
  });
  const position = hub.hub.nextSourceInvalidation(partition);
  assert(position);
  expect((await hub.hub.applySourceInvalidation(position)).ok).toBe(true);
  expect((await hub.hub.confirmSourceInvalidation(position, 110)).ok).toBe(
    true,
  );
  return position;
}

export async function createEscalatedEffect(
  hub: TestHub,
  host: ReturnType<typeof openHost>,
  workId: string,
  index: number,
  nowMs: number,
  sourceInput: Awaited<ReturnType<typeof prepareSourceInput>>,
  journalState: { seq: number; tipDigest: string },
) {
  const { hostId, incarnation: boot, grantRevision } = host.state.current();
  const hexIdx = index.toString(16).padStart(8, "0");
  const reservationId = `aa${hexIdx.padStart(30, "0")}`;
  const invocationId = `bb${hexIdx.padStart(30, "0")}`;
  const offerId = `off-${hexIdx}`;
  const leaseId = `lease-${hexIdx}`;
  const launchTarget = {
    workflow: "pickup" as const,
    model: "claude-sonnet-4-5",
    workspaceDigest: `sha256:${"d".repeat(64)}`,
    bindingAuthorityGeneration: 1,
  };
  const itemNum = workId.split(":").at(-1) ?? "1";
  const offered = await hub.hub.recordWorkOffer({
    hostId,
    boot,
    grantRevision,
    workId,
    offerId,
    target: workId,
    evidenceRevision: 1,
    evaluation: 1,
    remaining: 3,
    expiresAtMs: nowMs + 600_000,
    targets: [
      { ...branch, ref: `refs/heads/jig/${itemNum}` },
      { ...assignment, itemId: `item-${itemNum}` },
    ],
    inputs: [sourceInput],
  });
  expect(offered.ok).toBe(true);
  const claimed = await hub.hub.claimWork({
    id: `c-${hexIdx}`,
    idempotencyKey: `claim-${hexIdx}`,
    hostId,
    boot,
    authorityGeneration: 1,
    grantRevision,
    workId,
    offerId,
    leaseId,
    expiresAtMs: nowMs + 600_000,
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    nowMs,
  });
  expect(claimed.ok).toBe(true);
  const attempt = claimed.ok ? claimed.value.attempt : 1;
  const effectDigest = computeEffectDigest({
    effectKind: "launch",
    workId,
    attempt,
    target: launchTarget,
  });
  const reserved = await hub.hub.reserveEffect({
    id: `r-${hexIdx}`,
    idempotencyKey: `res-${hexIdx}`,
    reservationId,
    hostId,
    boot,
    authorityGeneration: 1,
    grantRevision,
    workId,
    attempt,
    leaseId,
    expectedEvidenceRevision: 1,
    effectKind: "launch",
    target: launchTarget,
    effectDigest,
    evidenceDeadlineAtMs: nowMs + 300_000,
    nowMs,
  });
  expect(reserved.ok).toBe(true);
  const nextSeq = journalState.seq + 1;
  const linkFields = {
    seq: nextSeq,
    prevDigest: journalState.tipDigest,
    entryKind: "consume-pending" as const,
    reservationId,
    invocationId,
    recordedAtMs: nowMs,
  };
  const nextDigest = journalLinkDigest(linkFields);
  const consumed = await hub.hub.consumeEffect({
    id: `k-${hexIdx}`,
    reservationId,
    invocationId,
    hostId,
    boot,
    authorityGeneration: 1,
    grantRevision,
    workId,
    attempt,
    leaseId,
    expectedEvidenceRevision: 1,
    journalTipSeq: nextSeq,
    journalTipDigest: nextDigest,
    anchorExtension: [{ ...linkFields, entryDigest: nextDigest }],
    nowMs,
  });
  expect(consumed.ok).toBe(true);
  journalState.seq = nextSeq;
  journalState.tipDigest = nextDigest;
  const escalated = await hub.hub.escalateEffect({
    id: `e-${hexIdx}`,
    idempotencyKey: `esc-${hexIdx}`,
    reservationId,
    invocationId,
    workId,
    attempt,
    hostId,
    boot,
    authorityGeneration: 1,
    grantRevision,
    reason: "host-lost-contact",
    nowMs,
  });
  expect(escalated.ok).toBe(true);
}

export async function enrollSharedHost(
  scratch: ReturnType<typeof enrollmentScratch>,
  hub: TestHub,
) {
  const host = openHost(scratch, hub, "shared-host");
  await host.join({
    role: "dispatcher",
    hostKind: "shared",
    totalSlots: 4,
    label: "runner",
    scope: {
      repositories: [WIDGETS.repoId, SECRETS.repoId],
      queues: ["default"],
    },
  });
  return host;
}
