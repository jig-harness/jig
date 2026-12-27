import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { requestFailure } from "../../packages/hub/src/server/refusal.ts";
import {
  frameRefusal,
  frameReply,
  guardHostFrame,
  MAX_WAITING_REFUSALS,
  type ReplyContext,
  type ReplyCorrelation,
  type ReplyFrame,
} from "../../packages/hub/src/server/reply.ts";
import type { HubReply } from "../../packages/hub/src/server/types.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { accepted, grant, ownerEnrollment } from "./hub-storage-fixture.ts";
import {
  heldLog,
  hold,
  initial,
  offerToRunner,
  open,
  recoveryFixture,
  reservationId,
  reserveLaunch,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const signature = "X-Test-Signature";

function context(
  authority: RecoveredHubStorage,
  now: () => number,
): ReplyContext {
  return {
    instanceId: initial.instanceId,
    recoveryEpoch: authority.fence.recoveryEpoch,
    expectedManifestDigest: "manifest",
    signer: (headers) => headers.set(signature, "signed"),
    authority,
    accepting: () => true,
    refusals: { waiting: 0 },
    now,
    onDefect: undefined,
  };
}

function guard(
  serving: ReplyContext,
  reply: HubReply,
  correlation: ReplyCorrelation = {},
) {
  return guardHostFrame(
    serving,
    "host",
    correlation,
    (sign) => frameReply(serving, "host", correlation, reply, sign),
    reply,
  );
}

function sent(frame: ReplyFrame) {
  const message = JSON.parse(frame.bytes.toString("utf8"));
  return {
    status: frame.status,
    signed: frame.headers.has(signature),
    kind: message.kind,
    code: message.payload.code,
  };
}

function envelope(kind: string, payload: object): HubReply {
  return {
    status: 200,
    message: { kind, v: 1, id: "reply", replyTo: "request", payload },
  };
}

async function revoke(hub: RecoveredHubStorage) {
  const revoked = {
    ...grant,
    subject: runner.hostId,
    revision: 2,
    enabled: false,
  };
  expect(await hub.recordDirectoryGrant(revoked)).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({ ...revoked, destination: "work" }),
  ).toEqual(accepted);
}

test("a reservation reply is signed only while its grant is current", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const serving = context(hub, () => 220);
  const consume = await reserveLaunch(hub);
  const reserved = envelope("effect.reserved", {
    reservationId,
    workId: consume.workId,
    attempt: 1,
    effectKind: "launch",
    effectDigest: `sha256:${"a".repeat(64)}`,
    expiresAtMs: 890,
    serverTimeMs: 220,
  });
  expect(sent(await guard(serving, reserved))).toMatchObject({
    status: 200,
    signed: true,
    kind: "effect.reserved",
  });
  await revoke(hub);
  expect(sent(await guard(serving, reserved))).toEqual({
    status: 403,
    signed: true,
    kind: "error",
    code: "grant-stale",
  });
  const unfenced = { ...serving, authority: undefined };
  expect(sent(await guard(unfenced, reserved))).toMatchObject({
    status: 503,
    signed: false,
    code: "recovery-paused",
  });
});

test("a claim reply that waited past its lease is refused under the fence", async () => {
  using f = recoveryFixture();
  const held = heldLog(f);
  let clock = 220;
  using hub = await open(f, { log: held.log, now: () => clock });
  const serving = context(hub, () => clock);
  const claim = {
    ...(await offerToRunner(hub, runner)),
    leaseId: "e".repeat(32),
  };
  const claimed = await hub.claimWork(claim);
  if (!claimed.ok) throw new Error(claimed.code);
  const granted = envelope("work.granted", {
    instanceId: initial.instanceId,
    hostId: claim.hostId,
    incarnation: claim.boot,
    authorityGeneration: claim.authorityGeneration,
    grantRevision: claim.grantRevision,
    workId: claimed.value.workId,
    attempt: claimed.value.attempt,
    leaseId: claimed.value.leaseId,
    leaseExpiresAtMs: claimed.value.leaseExpiresAtMs,
    evidenceRevision: claimed.value.evidenceRevision,
    evaluationGeneration: claimed.value.evaluationGeneration,
    target: {
      targetKind: "pr-branch",
      prNumber: 7,
      branch: "topic",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    },
    serverTimeMs: 220,
  });
  clock = claim.expiresAtMs - 1;
  expect(sent(await guard(serving, granted))).toMatchObject({
    status: 200,
    signed: true,
    kind: "work.granted",
  });
  const gate = held.hold();
  const writing = hub.recordWorkControl(hold("first"));
  await gate.arrived;
  const queued = guard(serving, granted);
  clock = claim.expiresAtMs;
  gate.release();
  expect(await writing).toEqual(accepted);
  expect(sent(await queued)).toEqual({
    status: 409,
    signed: true,
    kind: "error",
    code: "lease-expired",
  });
});

test("an owner duty claim is signed only while the owner lease is live", async () => {
  using f = recoveryFixture();
  const repo = "sample/widgets";
  ownerEnrollment(f.db, { ...grant, subject: runner.hostId }, repo);
  let clock = 220;
  using hub = await open(f, { now: () => clock });
  const serving = context(hub, () => clock);
  const ownerDuty = { repo, ownerLeaseId: "9".repeat(32), ownerGeneration: 1 };
  const claim = {
    ...(await offerToRunner(hub, runner, undefined, "duty:test", {
      ownerDuty,
    })),
    leaseId: "e".repeat(32),
    ...ownerDuty,
  };
  const expiresAtMs = 450;
  expect(
    await hub.grantOwnerLease({
      ...claim,
      id: "owner-acquire",
      idempotencyKey: "owner-acquire",
      repository: repo,
      leaseId: ownerDuty.ownerLeaseId,
      expiresAtMs,
    }),
  ).toMatchObject(accepted);
  const claimed = await hub.claimWork(claim);
  if (!claimed.ok) throw new Error(claimed.code);
  const { grantedAtMs: serverTimeMs, ...receipt } = claimed.value;
  const granted = envelope("work.granted", {
    ...receipt,
    serverTimeMs,
    instanceId: initial.instanceId,
    hostId: claim.hostId,
    incarnation: claim.boot,
    authorityGeneration: claim.authorityGeneration,
    grantRevision: claim.grantRevision,
    target: { dutyKind: "notice", noticeKey: "notice", occurrenceId: "first" },
  });
  expect(sent(await guard(serving, granted))).toMatchObject({
    status: 200,
    signed: true,
    kind: "work.granted",
  });
  clock = expiresAtMs;
  expect(sent(await guard(serving, granted))).toEqual({
    status: 409,
    signed: true,
    kind: "error",
    code: "lease-expired",
  });
});

test("a deadline refusal keeps its signature and a reply that turns late loses it", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  let clock = 300;
  const serving = context(hub, () => clock);
  const reply = envelope("host.acked", { ackedStreamSeq: 1 });
  const late = { status: 504, kind: "error", code: "deadline-passed" };
  expect(sent(await guard(serving, reply, { deadlineAtMs: clock }))).toEqual({
    ...late,
    signed: true,
  });
  const turning = {
    ...serving,
    signer: (headers: Headers) => {
      headers.set(signature, "signed");
      clock = 400;
    },
  };
  expect(sent(await guard(turning, reply, { deadlineAtMs: 400 }))).toEqual({
    ...late,
    signed: false,
  });
});

test("unauthenticated refusals take a bounded share of the writer", async () => {
  using f = recoveryFixture();
  const held = heldLog(f);
  using hub = await open(f, { log: held.log });
  const serving = context(hub, () => 220);
  const gate = held.hold();
  const writing = hub.recordWorkControl(hold("first"));
  await gate.arrived;
  const refuse = () => {
    const correlation = { nonce: randomBytes(16).toString("base64url") };
    return guardHostFrame(serving, "host", correlation, (sign) =>
      frameRefusal(
        serving,
        "host",
        correlation,
        requestFailure("invalid-request"),
        sign,
      ),
    );
  };
  const waiting = Array.from({ length: MAX_WAITING_REFUSALS }, refuse);
  const refused = { status: 400, kind: "error", code: "invalid-request" };
  // The writer is still held, so only a reply that never queued can settle.
  expect(sent(await refuse())).toEqual({ ...refused, signed: false });
  gate.release();
  expect(await writing).toEqual(accepted);
  for (const frame of await Promise.all(waiting))
    expect(sent(frame)).toEqual({ ...refused, signed: true });
  expect(sent(await refuse())).toEqual({ ...refused, signed: true });
});
