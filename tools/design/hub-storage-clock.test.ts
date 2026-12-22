import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { canonicalDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  type HubRecoveryOptions,
  type RecoveredHubStorage,
  recoverHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import { accepted, branch, grant, host } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  heldLog,
  hold,
  initial,
  offerToRunner,
  open,
  recoveryFixture,
  reservationId,
  reserveLaunch,
  runner,
  target,
} from "./hub-storage-recovery-fixture.ts";

async function recoverCopy(
  f: Fixture,
  databasePath: string,
  options: Pick<HubRecoveryOptions, "reason"> & Partial<HubRecoveryOptions>,
) {
  const current = await f.anchor.readCoordinator(initial.instanceId);
  if (!current.ok) throw new Error(current.code);
  return recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: current.value,
      now: () => 300,
      ...options,
    },
  );
}

function backup(f: Fixture) {
  const path = join(f.dir, "backup.sqlite");
  f.db.query("VACUUM INTO ?").run(path);
  return path;
}

const restoreRequired = { ok: false, code: "restore-required" } as const;

test("a restore that stopped before its local commit cannot reopen without quarantine", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  const copy = backup(f);
  const stopped = await recoverCopy(f, copy, {
    reason: "restore",
    log: {
      ...f.anchor,
      async readPartitions() {
        throw new Error("the restoring process stopped");
      },
    },
  });
  expect(stopped).toMatchObject({ ok: false });
  expect(await f.anchor.readCoordinator(initial.instanceId)).toMatchObject({
    value: { recoveryEpoch: 1 },
  });
  expect(await recoverCopy(f, copy, { reason: "reconcile" })).toEqual(
    restoreRequired,
  );
  const restored = await recoverCopy(f, copy, { reason: "restore" });
  if (!restored.ok) throw new Error(restored.code);
  using active = restored.value;
  expect(await active.consumeEffect(consume)).toMatchObject({
    ok: false,
    code: "grant-stale",
  });
  // The stopped restore took generation 2, so this one took the next.
  expect(
    await active.consumeEffect({ ...consume, authorityGeneration: 3 }),
  ).toMatchObject({ ok: false, code: "quarantine-active" });
  using local = new Database(copy, { readonly: true });
  expect(
    local.query("SELECT quarantine_until FROM instance_root").get(),
  ).toEqual({ quarantine_until: 360_300 });
});

test("a copy from an earlier recovery epoch needs a restore even when it misses nothing", async () => {
  for (const opened of [false, true]) {
    using f = recoveryFixture();
    const unopened = opened ? undefined : backup(f);
    using first = await open(f);
    const copy = unopened ?? backup(f);
    first[Symbol.dispose]();
    const live = f.config.databasePath;
    const restored = await recoverCopy(f, live, { reason: "restore" });
    if (!restored.ok) throw new Error(restored.code);
    restored.value[Symbol.dispose]();
    expect(await recoverCopy(f, copy, { reason: "reconcile" })).toEqual(
      restoreRequired,
    );
    const again = await recoverCopy(f, live, { reason: "reconcile" });
    if (!again.ok) throw new Error(again.code);
    again.value[Symbol.dispose]();
  }
});

test("a same-epoch copy one decision behind recovers the spent admission", async () => {
  using f = recoveryFixture();
  using live = await open(f);
  const consume = await reserveLaunch(live);
  const copy = backup(f);
  expect(await live.consumeEffect(consume)).toMatchObject(accepted);
  const recovered = await recoverCopy(f, copy, { reason: "reconcile" });
  if (!recovered.ok) throw new Error(recovered.code);
  using active = recovered.value;
  expect(active.partitionHead("work")).toEqual(live.partitionHead("work"));
  expect(await active.consumeEffect({ ...consume, id: "again" })).toMatchObject(
    { ok: false, code: "already-consumed" },
  );
  expect(await live.recordWorkControl(hold("old"))).toMatchObject({
    ok: false,
    code: "recovery-paused",
  });
  expect(await live.sign(() => "must not sign")).toMatchObject({ ok: false });
});

/** Queue a decision at `before`, then let the Hub clock reach `after` while
 * another decision holds the writer. The caller's own time stays at `before`. */
async function late<Prepared, Outcome>(
  before: number,
  after: number,
  prepare: (hub: RecoveredHubStorage) => Promise<Prepared>,
  decide: (
    hub: RecoveredHubStorage,
    prepared: Prepared,
    nowMs: number,
  ) => Outcome,
) {
  using f = recoveryFixture();
  const held = heldLog(f);
  let clock = host.nowMs;
  using hub = await open(f, { log: held.log, now: () => clock });
  const prepared = await prepare(hub);
  clock = before;
  const gate = held.hold();
  const writing = hub.recordWorkControl(hold("first"));
  await gate.arrived;
  const queued = decide(hub, prepared, before);
  clock = after;
  gate.release();
  expect(await writing).toEqual(accepted);
  return await queued;
}

const claimed = async (hub: RecoveredHubStorage) => {
  const claim = await offerToRunner(hub, runner);
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  return claim;
};

async function ownerGrant(hub: RecoveredHubStorage) {
  expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
  for (const destination of grant.destinations)
    expect(
      await hub.applyDirectoryGrant({
        subject: grant.subject,
        revision: grant.revision,
        destination,
      }),
    ).toEqual(accepted);
}

function reservation(claim: Awaited<ReturnType<typeof claimed>>) {
  const effect = {
    effectKind: "launch",
    workId: claim.workId,
    attempt: 1,
    target,
  } as const;
  return {
    ...claim,
    ...effect,
    id: "reserve",
    idempotencyKey: "reserve-key",
    reservationId,
    effectDigest: canonicalDigest(effect),
    exclusiveTargets: [branch],
    evidenceDeadlineAtMs: 200_000,
  };
}

const offerExpiry = 500;
const leaseExpiry = 900;

test("a queued claim cannot take an offer that expired while it waited", async () => {
  const claim = (
    hub: RecoveredHubStorage,
    input: Awaited<ReturnType<typeof offerToRunner>>,
    nowMs: number,
  ) => hub.claimWork({ ...input, nowMs });
  const prepare = (hub: RecoveredHubStorage) => offerToRunner(hub, runner);
  expect(
    await late(offerExpiry - 1, offerExpiry - 1, prepare, claim),
  ).toMatchObject({ ok: true, value: { grantedAtMs: offerExpiry - 1 } });
  expect(
    await late(offerExpiry - 1, offerExpiry, prepare, claim),
  ).toMatchObject({ ok: false, code: "work-unavailable" });
});

test("a queued claim cannot return a lease that lapsed while it waited", async () => {
  expect(
    await late(
      400,
      leaseExpiry,
      (hub) => offerToRunner(hub, runner),
      (hub, claim, nowMs) =>
        hub.claimWork({ ...claim, expiresAtMs: 450, nowMs }),
    ),
  ).toMatchObject({ ok: false, code: "lease-unavailable" });
  expect(
    await late(leaseExpiry - 1, leaseExpiry, claimed, (hub, claim, nowMs) =>
      hub.claimWork({ ...claim, nowMs }),
    ),
  ).toMatchObject({ ok: false, code: "lease-expired" });
});

test("a queued reservation uses the lease and the minute that remain under the lock", async () => {
  expect(
    await late(leaseExpiry - 1, leaseExpiry, claimed, (hub, claim, nowMs) =>
      hub.reserveEffect({ ...reservation(claim), nowMs }),
    ),
  ).toMatchObject({ ok: false, code: "lease-lost" });
  expect(
    await late(
      210,
      400,
      async (hub) => {
        const claim = await offerToRunner(hub, runner);
        const long = { ...claim, expiresAtMs: 100_000 };
        expect(await hub.claimWork(long)).toMatchObject(accepted);
        return long;
      },
      (hub, claim, nowMs) =>
        hub.reserveEffect({ ...reservation(claim), nowMs }),
    ),
  ).toMatchObject({ ok: true, value: { expiresAtMs: 60_400 } });
});

test("a queued consume cannot spend a reservation that expired while it waited", async () => {
  // The fixture's evidence deadline ends this reservation before its lease.
  const expiry = 890;
  const consume = (
    hub: RecoveredHubStorage,
    input: Awaited<ReturnType<typeof reserveLaunch>>,
    nowMs: number,
  ) => hub.consumeEffect({ ...input, nowMs });
  expect(
    await late(expiry - 2, expiry - 1, reserveLaunch, consume),
  ).toMatchObject({ ok: true, value: { admittedAtMs: expiry - 1 } });
  expect(await late(expiry - 1, expiry, reserveLaunch, consume)).toMatchObject({
    ok: false,
    code: "reservation-expired",
  });
});

test("a queued decision cannot use a grant that expired while it waited", async () => {
  const { expiresAtMs } = grant;
  const stale = { ok: false, code: "grant-stale" };
  const unavailable = { ok: false, code: "grant-unavailable" };
  expect(
    await late(
      expiresAtMs - 1,
      expiresAtMs,
      async (hub) => {
        const consume = await reserveLaunch(hub);
        expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
        return consume;
      },
      (hub, consume, nowMs) =>
        hub.escalateEffect({
          ...consume,
          id: "escalate",
          idempotencyKey: "escalate",
          nowMs,
        }),
    ),
  ).toMatchObject(stale);
  expect(
    await late(expiresAtMs - 1, expiresAtMs, ownerGrant, (hub, _, nowMs) =>
      hub.acquireOwnerLease({
        ...host,
        nowMs,
        repository: "repository",
        leaseId: "owner",
        expiresAtMs: expiresAtMs + 1_000,
      }),
    ),
  ).toMatchObject(unavailable);
  expect(
    await late(expiresAtMs - 1, expiresAtMs, ownerGrant, (hub, _, nowMs) =>
      hub.acknowledgeHostFeed(
        { ...host, nowMs },
        {
          kind: "host.ack",
          v: 1,
          id: "ack",
          payload: { streamSeq: 1, cursor: "cursor" },
        },
      ),
    ),
  ).toMatchObject(unavailable);
});

test("a queued owner lease cannot begin after its own expiry", async () => {
  expect(
    await late(400, leaseExpiry, ownerGrant, (hub, _, nowMs) =>
      hub.acquireOwnerLease({
        ...host,
        nowMs,
        repository: "repository",
        leaseId: "owner",
        expiresAtMs: leaseExpiry,
      }),
    ),
  ).toEqual({ ok: false, code: "lease-unavailable" });
});
