import { expect, test } from "bun:test";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import { OWNER_DRAIN_MS } from "../../packages/hub/src/storage/owner-leases.ts";
import { offerBody } from "../../packages/hub/src/storage/work.ts";
import {
  accepted,
  assignment,
  branch,
  grant,
  instance,
  ownerEnrollment,
} from "./hub-storage-fixture.ts";
import {
  chainLink,
  journal,
  offerToRunner,
  open,
  otherEffect,
  recoveryFixture,
  runner,
  target,
} from "./hub-storage-recovery-fixture.ts";

const repo = otherEffect.target.repo;
const expires = 450;
const workEnds = 120_000;
const ownerLeaseId = "9".repeat(32);
const proof = { ownerLeaseId, ownerGeneration: 1 };
const ownerDuty = { ...proof, repo };
const nextHost = { ...runner, hostId: "2".repeat(32) };
const workId = "duty:test";
const claimLeaseId = "e".repeat(32);
const launch = {
  effectKind: "launch",
  target: { ...target, workflow: "owner.duty" },
} as const;
const written = {
  effectKind: "forge.write",
  target: otherEffect.target,
} as const;

type Hub = Awaited<ReturnType<typeof open>>;
type Claim = Awaited<ReturnType<typeof offerToRunner>>;

async function dutyOffer(hub: Hub) {
  const claim = await offerToRunner(hub, runner, workEnds, workId, {
    ownerDuty,
  });
  return { ...claim, leaseId: claimLeaseId };
}

function acquire(
  hub: Hub,
  owner = runner,
  leaseId = ownerLeaseId,
  expiresAtMs = owner === runner ? expires : workEnds,
) {
  return hub.grantOwnerLease({
    ...owner,
    authorityGeneration: instance.generation,
    id: `grant-${leaseId}`,
    idempotencyKey: `grant-${leaseId}`,
    leaseId,
    repository: repo,
    expiresAtMs,
  });
}

async function addSuccessor(hub: Hub) {
  const subject = nextHost.hostId;
  const next = { ...grant, subject, expiresAtMs: workEnds };
  expect(await hub.recordDirectoryGrant(next)).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({ ...next, destination: "work" }),
  ).toEqual(accepted);
}

function enroll(f: ReturnType<typeof recoveryFixture>, owner = runner) {
  ownerEnrollment(
    f.db,
    { ...grant, subject: owner.hostId, expiresAtMs: workEnds },
    repo,
  );
}

function requests(
  claim: Claim,
  effect: typeof launch | typeof written,
  previous?: ReturnType<typeof chainLink>,
) {
  const reservationId = (effect.effectKind === "launch" ? "a" : "c").repeat(32);
  const invocationId = (effect.effectKind === "launch" ? "b" : "d").repeat(32);
  const attempt = 1;
  const fields = { ...effect, workId: claim.workId, attempt };
  const pending = chainLink(
    (previous?.seq ?? 0) + 1,
    previous?.entryDigest ?? journalGenesis(journal),
    "consume-pending",
    reservationId,
    invocationId,
  );
  const common = { ...claim, ...proof, attempt, reservationId };
  return {
    reserve: {
      ...common,
      ...fields,
      id: `reserve-${reservationId}`,
      idempotencyKey: `reserve-${reservationId}`,
      effectDigest: effectDigest(fields),
      exclusiveTargets: [effect.effectKind === "launch" ? branch : assignment],
      evidenceDeadlineAtMs: 890,
    },
    consume: {
      ...common,
      id: `consume-${reservationId}`,
      invocationId,
      journalTipSeq: pending.seq,
      journalTipDigest: pending.entryDigest,
      anchorExtension: [pending],
    },
    pending,
  };
}

const lost = { ok: false, code: "lease-lost" };
const expired = { ok: false, code: "lease-expired" };

test("claim requires both owner lease fields even when the host still owns the repository", async () => {
  using f = recoveryFixture();
  enroll(f);
  using hub = await open(f);
  const claim = await dutyOffer(hub);
  expect(await acquire(hub)).toMatchObject(accepted);
  expect(await hub.claimWork(claim)).toMatchObject({
    ok: false,
    code: "outside-scope",
  });
  expect(await hub.claimWork({ ...claim, ownerLeaseId })).toMatchObject({
    ok: false,
    code: "outside-scope",
  });
  expect(
    await hub.claimWork({ ...claim, ...proof, ownerGeneration: 2 }),
  ).toMatchObject(lost);
  expect(await hub.claimWork({ ...claim, ...proof })).toMatchObject(accepted);
});

test("the announced duty must name the same owner generation as the stored offer", async () => {
  using f = recoveryFixture();
  enroll(f);
  const config = {
    ...f.config,
    repositories: [{ repoId: repo, repositoryId: branch.repositoryId }],
  };
  using hub = await open({ ...f, config });
  const claim = { ...(await dutyOffer(hub)), ...proof };
  expect(await acquire(hub)).toMatchObject(accepted);
  const dutyKind = "notice";
  const announcement = {
    repo,
    workId: claim.workId,
    offerId: claim.offerId,
    dutyKind,
    target: { dutyKind, noticeKey: "notice", occurrenceId: "occurrence" },
    ownerGeneration: 2,
    evidenceRevision: claim.expectedEvidenceRevision,
    evaluationGeneration: claim.evaluationGeneration,
    grantRevision: claim.grantRevision,
    offerExpiresAtMs: workEnds,
  };
  f.db.run("INSERT INTO stream_delta VALUES ('work','dispatcher',1,0,1,?,?)", [
    claim.hostId,
    JSON.stringify(announcement),
  ]);
  expect(await hub.claimWork(claim)).toMatchObject({
    ok: false,
    code: "outside-scope",
  });
  f.db.run(
    "UPDATE stream_delta SET delta=json_set(delta,'$.ownerGeneration',1)",
  );
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
});

test("an open offer cannot be claimed after its owner lease moves to another host", async () => {
  using f = recoveryFixture();
  enroll(f);
  enroll(f, nextHost);
  let now = 220;
  using hub = await open(f, { now: () => now });
  const claim = await dutyOffer(hub);
  await addSuccessor(hub);
  expect(await acquire(hub)).toMatchObject(accepted);
  now = expires + OWNER_DRAIN_MS;
  const successorId = "8".repeat(32);
  expect(await acquire(hub, nextHost, successorId)).toMatchObject({
    ...accepted,
    value: { ownerLeaseId: successorId, ownerGeneration: 2 },
  });
  expect(await hub.claimWork({ ...claim, ...proof })).toMatchObject(lost);
  const newer = { ...claim, ownerLeaseId: successorId, ownerGeneration: 2 };
  expect(await hub.claimWork(newer)).toMatchObject(lost);
  expect(await hub.claimWork({ ...newer, ...nextHost })).toMatchObject({
    ok: false,
    code: "work-unavailable",
  });
});

test("claim replay and launch reservation refuse an owner lease at its expiry", async () => {
  using f = recoveryFixture();
  enroll(f);
  let now = 220;
  using hub = await open(f, { now: () => now });
  const claim = { ...(await dutyOffer(hub)), ...proof };
  expect(await acquire(hub)).toMatchObject(accepted);
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  now = expires;
  expect(await hub.claimWork(claim)).toMatchObject(expired);
  expect(
    await hub.reserveEffect(requests(claim, launch).reserve),
  ).toMatchObject(expired);
});

test("replaying an expired owner duty closes the expired attempt that made no reservation", async () => {
  using f = recoveryFixture();
  enroll(f);
  let now = 220;
  using hub = await open(f, { now: () => now });
  const claim = { ...(await dutyOffer(hub)), ...proof, expiresAtMs: expires };
  expect(await acquire(hub)).toMatchObject(accepted);
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  now = expires;
  expect(await hub.claimWork(claim)).toMatchObject(expired);
  expect(f.db.query("SELECT terminal FROM attempt").get()).toEqual({
    terminal: "released:refused-before-launch",
  });
  expect(f.db.query("SELECT 1 FROM exclusive_target").get()).toBeNull();
});

test("an owner duty cannot be stored with an ordinary offer's options", () => {
  expect(() =>
    offerBody({
      targets: [branch],
      inputs: [{ partition: "tracker:tracker", target: "item", watermark: 1 }],
      ownerDuty,
      automatic: true,
    }),
  ).toThrow("invalid owner duty");
});

test("a successor waits for the previous owner's admitted launch even after the attempt releases", async () => {
  using f = recoveryFixture();
  enroll(f);
  enroll(f, nextHost);
  let now = 220;
  using hub = await open(f, { now: () => now });
  const claim = { ...(await dutyOffer(hub)), ...proof };
  await addSuccessor(hub);
  expect(await acquire(hub, runner, ownerLeaseId, workEnds)).toMatchObject(
    accepted,
  );
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  const start = requests(claim, launch);
  expect(
    await hub.reserveEffect({
      ...start.reserve,
      evidenceDeadlineAtMs: workEnds,
    }),
  ).toMatchObject(accepted);
  const admission = await hub.consumeEffect(start.consume);
  if (!admission.ok) throw new Error(admission.code);
  expect(
    await hub.signAdmission(admission.value, () => "signed"),
  ).toMatchObject({ ok: true });
  expect(
    await hub.releaseLease({
      ...claim,
      attempt: 1,
      id: "release-work",
      idempotencyKey: "release-work",
      reason: "host-shutdown",
    }),
  ).toMatchObject({ ...accepted, value: { exclusivityStillHeld: true } });
  f.db.run("UPDATE owner_lease SET released_ms=?", [now]);
  now += OWNER_DRAIN_MS;
  const successorId = "8".repeat(32);
  expect(await acquire(hub, nextHost, successorId)).toMatchObject({
    ok: false,
    code: "lease-unavailable",
  });
  const settled = {
    ...start.consume,
    id: "started",
    idempotencyKey: "started",
  };
  expect(
    await hub.settleEffect(settled, {
      resolution: "confirmed-applied",
      appliedProof: {
        kind: "launch-started",
        workerRunId: "worker",
        startedAtMs: 221,
      },
    }),
  ).toMatchObject(accepted);
  expect(
    await hub.settleEffect(
      { ...settled, id: "exited", idempotencyKey: "exited" },
      {
        resolution: "confirmed-applied",
        appliedProof: {
          kind: "launch-exited",
          workerRunId: "worker",
          exitedAtMs: 222,
          exitCode: 0,
          zeroLiveProcesses: true,
        },
      },
    ),
  ).toMatchObject(accepted);
  expect(await acquire(hub, nextHost, successorId)).toMatchObject({
    ...accepted,
    value: { ownerGeneration: 2 },
  });
});

test("loss between claim and launch refuses consumption even with a reserved launch", async () => {
  using f = recoveryFixture();
  enroll(f);
  using hub = await open(f);
  const claim = { ...(await dutyOffer(hub)), ...proof };
  expect(await acquire(hub)).toMatchObject(accepted);
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  const start = requests(claim, launch);
  expect(await hub.reserveEffect(start.reserve)).toMatchObject(accepted);
  const { ownerLeaseId: _lease, ...partialProof } = start.consume;
  expect(await hub.consumeEffect(partialProof)).toMatchObject({
    ok: false,
    code: "effect-forbidden",
  });
  f.db.run("UPDATE owner_lease SET released_ms=220");
  expect(await hub.reserveEffect(start.reserve)).toMatchObject(lost);
  expect(await hub.consumeEffect(start.consume)).toMatchObject(lost);
  expect(hub.effectStatus(start.reserve.reservationId)).toMatchObject({
    state: "reserved",
  });
});

test("loss between launch and a write refuses a reserved write without burning the invocation", async () => {
  using f = recoveryFixture();
  enroll(f);
  using hub = await open(f);
  const claim = { ...(await dutyOffer(hub)), ...proof };
  expect(await acquire(hub)).toMatchObject(accepted);
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  const start = requests(claim, launch);
  expect(await hub.reserveEffect(start.reserve)).toMatchObject(accepted);
  expect(await hub.consumeEffect(start.consume)).toMatchObject(accepted);
  const write = requests(claim, written, start.pending);
  expect(
    await hub.settleEffect(
      { ...start.consume, id: "started", idempotencyKey: "started" },
      {
        resolution: "confirmed-applied",
        appliedProof: {
          kind: "launch-started",
          workerRunId: "worker",
          startedAtMs: 221,
        },
      },
    ),
  ).toMatchObject(accepted);
  expect(await hub.reserveEffect(write.reserve)).toMatchObject(accepted);
  f.db.run("UPDATE owner_lease SET released_ms=220");
  expect(await hub.consumeEffect(write.consume)).toMatchObject(lost);
  expect(hub.effectStatus(write.reserve.reservationId)).toMatchObject({
    state: "reserved",
  });
  expect(hub.burnTip(claim.hostId, claim.boot)).toMatchObject({
    seq: start.pending.seq,
  });
  expect(
    await hub.settleEffect(
      { ...start.consume, id: "exited", idempotencyKey: "exited" },
      {
        resolution: "confirmed-applied",
        appliedProof: {
          kind: "launch-exited",
          workerRunId: "worker",
          exitedAtMs: 222,
          exitCode: 0,
          zeroLiveProcesses: true,
        },
      },
    ),
  ).toMatchObject(accepted);
});

test("a write is admitted under its own live check and its receipt ends with owner authority", async () => {
  using f = recoveryFixture();
  enroll(f);
  using hub = await open(f);
  const claim = { ...(await dutyOffer(hub)), ...proof };
  expect(await acquire(hub)).toMatchObject(accepted);
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  const write = requests(claim, written);
  expect(await hub.reserveEffect(write.reserve)).toMatchObject(accepted);
  const admitted = await hub.consumeEffect(write.consume);
  expect(admitted).toMatchObject({
    ...accepted,
    value: { receiptExpiresAtMs: expires },
  });
  if (!admitted.ok) throw new Error(admitted.code);
  f.db.run("UPDATE owner_lease SET released_ms=220");
  expect(await hub.signAdmission(admitted.value, () => "signed")).toMatchObject(
    { ok: false },
  );
});
