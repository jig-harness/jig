import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { createSqliteViewerWorkStore } from "../../packages/hub/src/adapters/viewer/sqlite-work-store.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import {
  burnAttestationBytes,
  canonicalDigest,
} from "../../packages/hub/src/storage/burn.ts";
import {
  type HubRecoveryOptions,
  recoverHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import type { LocalBurnAttestation } from "../../packages/protocol/src/contract/entry.ts";
import {
  accepted,
  assignment,
  branch,
  grant,
  unchanged,
} from "./hub-storage-fixture.ts";
import {
  chainLink,
  initial,
  invocationId,
  journal,
  recoveryFixture,
  reservationId,
  reserveLaunch,
  runner,
  target,
} from "./hub-storage-recovery-fixture.ts";

type Fixture = ReturnType<typeof recoveryFixture>;

async function open(f: Fixture, options: Partial<HubRecoveryOptions> = {}) {
  const result = await recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => 220,
    ...options,
  });
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

/** Hold each append until the test lets it reach the independent log. */
function heldLog(f: Fixture) {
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

function hold(requestId: string) {
  return {
    action: "hold",
    requestId,
    actor: "operator",
    revision: 1,
    target: "unrelated",
  } as const;
}

const key = generateKeyPairSync("ed25519");

type Link = ReturnType<typeof chainLink>;

/** Attest that `chain` burns the invocation, seen from the `signed` tip. */
function attest(base: Link, burned: Link, chain: Link[], signed = base) {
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

function burnProof(pending: Link) {
  const burned = chainLink(2, pending.entryDigest, "burned-unused");
  return { burned, proof: attest(pending, burned, [burned]) };
}

const secondReservation = "c".repeat(32);
const secondInvocation = "d".repeat(32);

/** Reserve the attempt's other target and link its pending invocation. */
async function reserveSecond(
  hub: Awaited<ReturnType<typeof open>>,
  consume: Awaited<ReturnType<typeof reserveLaunch>>,
  prior: Link,
) {
  const effect = {
    effectKind: "launch",
    workId: consume.workId,
    attempt: consume.attempt,
    target,
  } as const;
  expect(
    await hub.reserveEffect({
      ...consume,
      ...effect,
      id: "reserve-second",
      idempotencyKey: "reserve-second",
      reservationId: secondReservation,
      effectDigest: canonicalDigest(effect),
      exclusiveTargets: [assignment],
      evidenceDeadlineAtMs: 890,
    }),
  ).toMatchObject(accepted);
  const link = chainLink(
    prior.seq + 1,
    prior.entryDigest,
    "consume-pending",
    secondReservation,
    secondInvocation,
  );
  return {
    ...consume,
    id: "consume-second",
    reservationId: secondReservation,
    invocationId: secondInvocation,
    journalTipSeq: link.seq,
    journalTipDigest: link.entryDigest,
    anchorExtension: [link],
  };
}

function consumeLink(consume: Awaited<ReturnType<typeof reserveLaunch>>) {
  const link = consume.anchorExtension[0];
  if (!link) throw new Error("Missing consume-pending link");
  return link;
}

test("an admission waits for another decision instead of losing its reply right", async () => {
  using f = recoveryFixture();
  const held = heldLog(f);
  using hub = await open(f, { log: held.log });
  const admitted = await hub.consumeEffect(await reserveLaunch(hub));
  if (!admitted.ok) throw new Error(admitted.code);
  const gate = held.hold();
  const writing = hub.recordWorkControl(hold("first"));
  await gate.arrived;
  const signed = hub.signAdmission(admitted.value, () => "signed");
  const queued = hub.recordWorkControl(hold("second"));
  gate.release();
  expect(await writing).toEqual(accepted);
  expect(await signed).toEqual({ ok: true, value: "signed" });
  expect(await queued).toEqual(accepted);
});

test("an uncertain append closes the decisions and signatures queued behind it", async () => {
  using f = recoveryFixture();
  const held = heldLog(f);
  using hub = await open(f, { log: held.log });
  const gate = held.hold();
  const writing = hub.recordWorkControl(hold("first"));
  await gate.arrived;
  let signed = false;
  const signing = hub.sign(() => {
    signed = true;
  });
  const queued = hub.recordWorkControl(hold("second"));
  expect(await f.anchor.advanceFence(hub.fence, "reconcile")).toMatchObject({
    ok: true,
  });
  gate.release();
  const paused = { ok: false, code: "recovery-paused" };
  expect(await writing).toMatchObject(paused);
  expect(await signing).toEqual({ ok: false, code: "unavailable" });
  expect(await queued).toMatchObject(paused);
  expect(signed).toBe(false);
  expect(f.db.query("SELECT request_id FROM control_request").all()).toEqual(
    [],
  );
});

test("the host's new incarnation settles or escalates the effects of its earlier one", async () => {
  for (const settle of [true, false]) {
    using f = recoveryFixture();
    using hub = await open(f);
    const consume = await reserveLaunch(hub);
    expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
    const revised = {
      ...grant,
      subject: runner.hostId,
      revision: 2,
      incarnation: "boot-2",
    };
    expect(await hub.recordDirectoryGrant(revised)).toEqual(accepted);
    expect(
      await hub.applyDirectoryGrant({ ...revised, destination: "work" }),
    ).toEqual(accepted);
    const { proof } = burnProof(consumeLink(consume));
    const settlement = {
      ...consume,
      id: "settlement",
      idempotencyKey: "settlement",
      proof,
      publicKey: key.publicKey,
    };
    expect(await hub.reconcileLocalBurn(settlement)).toMatchObject({
      ok: false,
      code: "grant-stale",
    });
    const current = { ...settlement, boot: "boot-2", grantRevision: 2 };
    if (settle) {
      expect(await hub.reconcileLocalBurn(current)).toMatchObject({
        ...accepted,
        value: { state: "confirmed-absent" },
      });
      continue;
    }
    expect(await hub.escalateEffect(current)).toEqual(accepted);
    expect(await hub.escalateEffect(current)).toEqual(unchanged);
    expect(
      await hub.escalateEffect({
        ...current,
        reservationId: "f".repeat(32),
      }),
    ).toMatchObject({ ok: false, code: "key-reused", status: 409 });
    expect(hub.effectStatus(reservationId)?.state).toBe("escalated");
    expect(
      f.db
        .query(
          "SELECT reservation FROM exclusive_target WHERE resource_kind='branch'",
        )
        .get(),
    ).toEqual({ reservation: reservationId });
    expect(
      await hub.reconcileLocalBurn({
        ...current,
        id: "late",
        idempotencyKey: "late",
      }),
    ).toMatchObject({ ok: false, code: "escalation-required" });
  }
});

test("an attempt reserves and consumes again after its burned launch settles", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  const { proof, burned } = burnProof(consumeLink(consume));
  expect(
    await hub.reconcileLocalBurn({
      ...consume,
      id: "burn",
      idempotencyKey: "burn",
      proof,
      publicKey: key.publicKey,
    }),
  ).toMatchObject(accepted);
  const effect = {
    effectKind: "launch",
    workId: consume.workId,
    attempt: consume.attempt,
    target,
  } as const;
  const again = {
    ...consume,
    ...effect,
    id: "reserve-again",
    idempotencyKey: "reserve-again",
    reservationId: "c".repeat(32),
    effectDigest: canonicalDigest(effect),
    exclusiveTargets: [branch],
    evidenceDeadlineAtMs: 890,
  };
  expect(await hub.reserveEffect(again)).toMatchObject(accepted);
  const other = { ...effect, target: { ...target, model: "other" } };
  expect(
    await hub.reserveEffect({
      ...again,
      ...other,
      effectDigest: canonicalDigest(other),
    }),
  ).toMatchObject({ ok: false, code: "key-reused", status: 409 });
  const link = chainLink(
    3,
    burned.entryDigest,
    "consume-pending",
    again.reservationId,
    "d".repeat(32),
  );
  expect(
    await hub.consumeEffect({
      ...consume,
      id: "consume-again",
      reservationId: again.reservationId,
      invocationId: link.invocationId,
      journalTipSeq: link.seq,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
    }),
  ).toMatchObject(accepted);
});

test("a revocation after consume stops the admission reply", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const admitted = await hub.consumeEffect(await reserveLaunch(hub));
  if (!admitted.ok) throw new Error(admitted.code);
  expect(
    await hub.recordDirectoryGrant({
      ...grant,
      subject: runner.hostId,
      revision: 2,
      enabled: false,
    }),
  ).toEqual(accepted);
  let emitted = false;
  expect(
    await hub.signAdmission(admitted.value, () => {
      emitted = true;
    }),
  ).toMatchObject({ ok: false, code: "grant-stale", status: 403 });
  expect(emitted).toBe(false);
  expect(hub.effectStatus(reservationId)?.state).toBe("possibly-started");
});

test("a spent invocation or request cannot admit another reservation", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  const second = await reserveSecond(hub, consume, consumeLink(consume));
  const spent = { ok: false, code: "already-consumed", status: 409 };
  expect(await hub.consumeEffect({ ...second, invocationId })).toMatchObject(
    spent,
  );
  expect(await hub.consumeEffect({ ...second, id: consume.id })).toMatchObject(
    spent,
  );
  expect(hub.effectStatus(secondReservation)?.state).toBe("reserved");
  expect(await hub.consumeEffect(second)).toMatchObject(accepted);
});

test("a burn overtaken again after its one re-sign escalates and keeps its lock", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  const first = consumeLink(consume);
  const { burned, proof } = burnProof(first);
  const second = await reserveSecond(hub, consume, burned);
  const later = consumeLink(second);
  expect(
    await hub.consumeEffect({ ...second, anchorExtension: [burned, later] }),
  ).toMatchObject(accepted);
  const settle = (
    id: string,
    effect: Pick<typeof consume, "reservationId" | "invocationId">,
    attestation: LocalBurnAttestation,
  ) =>
    hub.reconcileLocalBurn({
      ...consume,
      ...effect,
      id,
      idempotencyKey: id,
      proof: attestation,
      publicKey: key.publicKey,
    });
  expect(await settle("first", consume, proof)).toMatchObject({
    ok: false,
    code: "reconciliation-proof-invalid",
    liveTip: { seq: 3 },
  });
  const overtaking = chainLink(
    4,
    later.entryDigest,
    "burned-unused",
    secondReservation,
    secondInvocation,
  );
  expect(
    await settle("second", second, attest(later, overtaking, [overtaking])),
  ).toMatchObject({ ...accepted, value: { state: "confirmed-absent" } });
  expect(
    await settle(
      "resigned",
      consume,
      attest(first, burned, [burned, later], later),
    ),
  ).toMatchObject({
    ok: false,
    code: "escalation-required",
    liveTip: { seq: 4 },
  });
  expect(hub.effectStatus(reservationId)?.state).toBe("escalated");
  expect(
    f.db
      .query(
        "SELECT reservation FROM exclusive_target WHERE resource_kind='branch'",
      )
      .get(),
  ).toEqual({ reservation: reservationId });
});

test("an unconsumed reservation expires before it can be admitted", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  const { expires_ms: expiresAtMs } = f.db
    .query<{ expires_ms: number }, []>("SELECT expires_ms FROM effect")
    .get() ?? { expires_ms: 0 };
  expect(expiresAtMs).toBeGreaterThan(consume.nowMs);
  expect(
    await hub.consumeEffect({ ...consume, nowMs: expiresAtMs }),
  ).toMatchObject({ ok: false, code: "reservation-expired", status: 409 });
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
});

test("an admission refuses forged, reordered and overlong journal extensions", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  const first = consumeLink(consume);
  const next = chainLink(
    2,
    first.entryDigest,
    "consume-pending",
    "c".repeat(32),
    "d".repeat(32),
  );
  const invalid = {
    ok: false,
    code: "reconciliation-proof-invalid",
    status: 409,
  };
  const forged = { ...first, recordedAtMs: first.recordedAtMs + 1 };
  for (const anchorExtension of [[], [forged], [next], [first, first]])
    expect(
      await hub.consumeEffect({ ...consume, anchorExtension }),
    ).toMatchObject(invalid);
  expect(
    await hub.consumeEffect({ ...consume, journalTipDigest: next.entryDigest }),
  ).toMatchObject(invalid);
  const links = [first];
  while (links.length < 257) {
    const prior = links.at(-1) ?? first;
    links.push(
      chainLink(
        prior.seq + 1,
        prior.entryDigest,
        "consume-pending",
        "c".repeat(32),
        (prior.seq + 1).toString(16).padStart(32, "0"),
      ),
    );
  }
  const extend = (count: number) => ({
    ...consume,
    journalTipSeq: count,
    journalTipDigest: links[count - 1]?.entryDigest ?? "",
    anchorExtension: links.slice(0, count),
  });
  expect(await hub.consumeEffect(extend(257))).toMatchObject({
    ok: false,
    code: "escalation-required",
    status: 409,
  });
  expect(hub.burnTip(runner.hostId, runner.boot).seq).toBe(0);
  expect(await hub.consumeEffect(extend(256))).toMatchObject(accepted);
  expect(hub.burnTip(runner.hostId, runner.boot).seq).toBe(256);
});

test("refuses a change that recovery could not replay before appending it", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  f.db.exec(`CREATE TRIGGER cross_partition AFTER INSERT ON control_request BEGIN
    INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('directory','audit','other',1,'grant',1,'{}');
  END`);
  await expect(hub.recordWorkControl(hold("first"))).rejects.toThrow(
    "invalid recovery row change",
  );
  f.db.exec("DROP TRIGGER cross_partition");
  const tail = await f.anchor.readTail({
    ...hub.fence,
    partition: "work",
    localHead: { seq: 0, digest: `sha256:${"0".repeat(64)}` },
  });
  expect(tail.ok && tail.value.head.seq > 0).toBe(false);
  expect(await hub.recordWorkControl(hold("first"))).toEqual(accepted);
});

test("an older database needs a restore when it misses more than one decision", async () => {
  using f = recoveryFixture();
  const databasePath = join(f.dir, "backup.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  using hub = await open(f);
  for (const id of ["first", "second"])
    expect(await hub.recordWorkControl(hold(id))).toEqual(accepted);
  const recover = async (reason: "reconcile" | "restore") => {
    const current = await f.anchor.readCoordinator(initial.instanceId);
    if (!current.ok) throw new Error(current.code);
    return recoverHubStorage(
      { ...f.config, databasePath },
      {
        log: f.anchor,
        coordinator: f.anchor,
        expectedFence: current.value,
        reason,
        now: () => 300,
      },
    );
  };
  expect(await recover("reconcile")).toEqual({
    ok: false,
    code: "restore-required",
  });
  const restored = await recover("restore");
  if (!restored.ok) throw new Error(restored.code);
  using active = restored.value;
  expect(active.fence.recoveryEpoch).toBe(1);
  expect(active.partitionHead("work")?.sequence).toBe(2);
});

test("the viewer request store refuses a database the recovered authority owns", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  using database = new Database(f.config.databasePath);
  let pauses = 0;
  const store = createSqliteViewerWorkStore({
    database,
    recovery: f.anchor,
    fence: () => hub.fence,
    nowMs: () => 220,
    withWriters: (_signal, task) => task(),
    verifyAccess: () => ({ ok: true, value: undefined }),
    readWork() {
      throw new Error("The refused store must not read work");
    },
    applyControl() {
      throw new Error("The refused store must not decide");
    },
    pause() {
      pauses += 1;
    },
  });
  let decided = false;
  const result = await store.write(
    {
      instanceId: initial.instanceId,
      grantExpiresAtMs: 10_000,
    } as Parameters<typeof store.write>[0],
    new AbortController().signal,
    async () => {
      decided = true;
      return { ok: true, value: undefined };
    },
  );
  expect(result).toMatchObject({ ok: false, code: "recovery-paused" });
  expect(decided).toBe(false);
  expect(pauses).toBe(0);
  expect(await hub.recordWorkControl(hold("first"))).toEqual(accepted);
});
