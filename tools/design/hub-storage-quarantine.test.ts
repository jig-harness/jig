import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { startHub } from "../../packages/hub/src/server.ts";
import type {
  HubHandlers,
  HubReply,
  HubRequest,
} from "../../packages/hub/src/server/types.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import * as storage from "../../packages/hub/src/storage/index.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import {
  sendRequest,
  signedRequest,
  verifyHubReply,
  type WireReply,
} from "../packages/hub-server-wire.ts";
import { result } from "../packages/hub-server-messages.ts";
import { grant, ownerEnrollment, databaseAt } from "./hub-storage-fixture.ts";
import {
  burnProof,
  consumeLink,
  type Fixture,
  initial,
  key,
  offerToRunner,
  open,
  recoveryFixture,
  runner,
  reserveClaimed,
  reserveLaunch,
} from "./hub-storage-recovery-fixture.ts";

const LIFETIME = 100_000_000;
const SIX_MINUTES = 360_000;
const CODE = "quarantine-active";
const afterRestore = { authorityGeneration: 2 };

/** The Hub clock of every storage and server in a test. */
function clockAt(nowMs: number) {
  const clock = {
    nowMs,
    now: () => clock.nowMs,
  };
  return clock;
}

interface Scenario {
  /** Clock while the original Hub ran and consumed its effect. */
  readonly hubMs?: number;
  /** Clock at the restore. */
  readonly restoreMs?: number;
  /** Consume an effect before the backup is written; a settled Hub has none. */
  readonly effect?: boolean;
  /** Write the backup after the effect instead of before it. */
  readonly backupAfter?: boolean;
  /** Change the backup before it is restored. */
  readonly edit?: (backup: Database) => void;
  readonly ownerLease?: boolean;
  /** Leave the original Hub without an offer or a reservation. */
  readonly bare?: boolean;
}

/** A Hub restored from a backup, with the effect its original Hub consumed. */
async function restore(f: Fixture, scenario: Scenario = {}) {
  const { hubMs = 200, restoreMs = 200, effect = true } = scenario;
  const clock = clockAt(hubMs);
  const databasePath = join(f.dir, "backup.sqlite");
  const backup = () => f.db.query("VACUUM INTO ?").run(databasePath);
  if (!scenario.backupAfter) backup();
  using resources = new DisposableStack();
  const hub = resources.use(await open(f, { now: clock.now }));
  const consume = scenario.bare
    ? undefined
    : await reserveLaunch(hub, LIFETIME);
  if (effect && consume)
    expect(await hub.consumeEffect(consume)).toMatchObject({ ok: true });
  if (scenario.ownerLease) {
    expect(
      await hub.acquireOwnerLease({
        repository: "sample/widgets",
        leaseId: "9".repeat(32),
        hostId: runner.hostId,
        boot: runner.boot,
        grantRevision: runner.grantRevision,
        nowMs: hubMs,
        expiresAtMs: LIFETIME,
      }),
    ).toMatchObject({ ok: true });
  }
  if (scenario.backupAfter) backup();
  if (scenario.edit) {
    using copy = databaseAt(databasePath);
    scenario.edit(copy);
  }
  clock.nowMs = restoreMs;
  const next = await storage.recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: hub.fence,
      reason: "restore",
      now: clock.now,
    },
  );
  if (!next.ok) throw new Error(next.code);
  const recovered = resources.use(next.value);
  if (consume)
    expect(await recovered.consumeEffect(consume)).toMatchObject({
      ok: false,
      code: "grant-stale",
    });
  // The host greeted the restored Hub and learned its authority generation.
  const greeted = consume && { ...consume, ...afterRestore };
  const owned = resources.move();
  return {
    hub,
    recovered,
    consume: greeted,
    clock,
    databasePath,
    [Symbol.dispose]: () => owned.dispose(),
  };
}

type Restored = Awaited<ReturnType<typeof restore>>;

function consumed({ consume }: Restored) {
  if (!consume) throw new Error("The scenario reserved no effect");
  return consume;
}

function settle(restored: Restored, how: "escalate" | "burn") {
  const { recovered } = restored;
  const consume = consumed(restored);
  if (how === "escalate")
    return recovered.escalateEffect({
      ...consume,
      id: "escalate",
      idempotencyKey: "escalate",
    });
  const { proof } = burnProof(consumeLink(consume));
  return recovered.reconcileLocalBurn({
    ...consume,
    id: "burn",
    idempotencyKey: "burn",
    proof,
    publicKey: key.publicKey,
  });
}

/** A Hub server on the recovered storage, signed requests included. */
async function serve({ recovered, clock }: Restored) {
  const hostKey = generateKeyPairSync("ed25519");
  const hubKey = generateKeyPairSync("ed25519");
  const identity = {
    instanceId: initial.instanceId,
    recoveryEpoch: recovered.fence.recoveryEpoch,
  };
  const reached: string[] = [];
  const handlers: HubHandlers = {
    host: {
      "work.claim"(request: HubRequest): HubReply {
        const { id } = request.message as { id: string };
        reached.push(id);
        return {
          status: 200,
          message: {
            kind: "work.granted",
            v: 1,
            id: `granted-${id}`,
            replyTo: id,
            payload: {
              instanceId: identity.instanceId,
              hostId: runner.hostId,
              incarnation: runner.boot,
              ...afterRestore,
              workId: "work-order",
              attempt: 1,
              leaseId: "e".repeat(32),
              leaseExpiresAtMs: LIFETIME,
              evidenceRevision: 1,
              evaluationGeneration: 1,
              grantRevision: runner.grantRevision,
              target: {
                targetKind: "pr-branch",
                prNumber: 7,
                branch: "jig/test",
                headSha: "a".repeat(40),
                baseSha: "b".repeat(40),
              },
              serverTimeMs: clock.nowMs,
              replayed: false,
            },
          },
        };
      },
    },
  };
  const address = { hostname: "127.0.0.1", port: 0 };
  const digest = "f".repeat(64);
  const started = await startHub({
    instanceId: identity.instanceId,
    recoveryEpoch: identity.recoveryEpoch,
    authority: recovered,
    signingKey: hubKey.privateKey,
    now: clock.now,
    listeners: { host: address, feed: address, webhooks: address },
    handlers,
    auth: {
      credential: () => ({
        instanceId: identity.instanceId,
        publicKey: hostKey.publicKey,
        incarnation: runner.boot,
        audience: "host",
        state: "active",
      }),
      recordNonce: () => "recorded",
    },
    startup: {
      schemaVersion: HUB_SCHEMA_VERSION,
      expectedManifestDigest: digest,
      expectedPackageDigest: digest,
      packageDigest: digest,
      recovery: {
        local: EMPTY_RECOVERY_CHECKPOINT,
        anchor: EMPTY_RECOVERY_CHECKPOINT,
        recoveryEpoch: identity.recoveryEpoch,
        quarantineEndsAtMs: null,
      },
    },
  });
  if (!started.ok) throw new Error(started.failure.code);
  const server = started.value;
  const url = server.listeners.host;
  if (!url) throw new Error("The host listener is inactive");
  const publicKey = createPublicKey(hubKey.privateKey);
  let sequence = 0;

  async function signed(path: string, document: object): Promise<WireReply> {
    const created = Math.floor(clock.nowMs / 1_000);
    const request = signedRequest(
      hostKey.privateKey,
      path,
      JSON.stringify(document),
      {
        ...identity,
        incarnation: runner.boot,
        created,
        expires: created + 20,
      },
    );
    const reply = await sendRequest(url, request.message);
    const kind = (JSON.parse(reply.bytes.toString("utf8")) as { kind: string })
      .kind;
    verifyHubReply(reply, publicKey, request.nonce, kind, identity);
    return reply;
  }

  return {
    reached,
    claim: () =>
      signed("/v1/work/claim", {
        id: `claim-${++sequence}`,
        kind: "work.claim",
        v: 1,
        payload: {
          idempotencyKey: `claim-${sequence}`,
          offerId: "a".repeat(32),
          workId: "work-order",
          expectedEvidenceRevision: 1,
          evaluationGeneration: 1,
          grantRevision: runner.grantRevision,
        },
      }),
    renew: (document: object) => signed("/v1/lease/renew", document),
    async epoch() {
      const challenge = Buffer.from(
        `quarantine-test-challenge-${++sequence}`,
      ).toString("base64url");
      const reply = await sendRequest(url, {
        path: "/v1/epoch",
        body: JSON.stringify({
          id: `epoch-${sequence}`,
          kind: "epoch.fetch",
          v: 1,
          payload: { challenge },
        }),
      });
      verifyHubReply(reply, publicKey, challenge, "epoch.current", identity);
      return (
        JSON.parse(reply.bytes.toString("utf8")) as {
          payload: {
            quarantineActive: boolean;
            quarantineEndsAtMs: number | null;
          };
        }
      ).payload;
    },
    stop: () => server.stop(),
  };
}

type Served = Awaited<ReturnType<typeof serve>>;

/** The Hub refuses the claim for quarantine, without running its handler. */
async function expectClosed(served: Served) {
  const before = served.reached.length;
  const reply = await served.claim();
  expect(reply.status).toBe(503);
  expect(result(reply).payload.code).toBe(CODE);
  expect(served.reached).toHaveLength(before);
}

/** The claim got past quarantine and ran its handler. */
async function expectOpen(served: Served) {
  const before = served.reached.length;
  const reply = await served.claim();
  expect(reply.status, reply.bytes.toString("utf8")).toBe(200);
  expect(served.reached).toHaveLength(before + 1);
}

async function storageRefusal(restored: Restored) {
  const result = await restored.recovered.consumeEffect(consumed(restored));
  return result.ok ? undefined : result.code;
}

for (const how of ["escalate", "burn"] as const) {
  test(`a restored consumed effect keeps the Hub closed past the deadline until it is ${how === "burn" ? "settled" : "escalated"}`, async () => {
    using f = recoveryFixture();
    using restored = await restore(f);
    const { recovered, clock } = restored;
    const ends = 200 + SIX_MINUTES;
    const served = await serve(restored);
    try {
      clock.nowMs = ends - 1;
      expect(recovered.quarantine()).toEqual({ active: true, endsAtMs: ends });
      expect(await served.epoch()).toMatchObject({
        quarantineActive: true,
        quarantineEndsAtMs: ends,
        issuedAtMs: ends - 1,
      });
      await expectClosed(served);

      clock.nowMs = ends;
      expect(recovered.quarantine()).toEqual({ active: true, endsAtMs: null });
      expect(await storageRefusal(restored)).toBe(CODE);
      expect(await served.epoch()).toMatchObject({
        quarantineActive: true,
        quarantineEndsAtMs: null,
      });
      await expectClosed(served);

      clock.nowMs = ends + 60_000;
      await expectClosed(served);

      expect(await settle(restored, how)).toMatchObject({ ok: true });
      expect(recovered.quarantine()).toEqual({ active: false, endsAtMs: null });
      expect(await storageRefusal(restored)).not.toBe(CODE);
      expect(await served.epoch()).toMatchObject({
        quarantineActive: false,
        quarantineEndsAtMs: null,
      });
      await expectOpen(served);
    } finally {
      expect(await served.stop()).toEqual({ ok: true, value: undefined });
    }
  });
}

test("an offer from before the backup cannot be claimed after a restore", async () => {
  using f = recoveryFixture();
  const clock = clockAt(200);
  using hub = await open(f, { now: clock.now });
  const claim = await offerToRunner(hub, runner, LIFETIME);
  const databasePath = join(f.dir, "backup.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  const restored = await storage.recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: hub.fence,
      reason: "restore",
      now: clock.now,
    },
  );
  if (!restored.ok) throw new Error(restored.code);
  using recovered = restored.value;
  clock.nowMs += SIX_MINUTES;
  expect(
    await recovered.claimWork({
      ...claim,
      ...afterRestore,
      nowMs: clock.nowMs,
    }),
  ).toMatchObject({ ok: false, code: "work-unavailable" });
});

test("a restore with no outstanding effect reopens at the deadline and later effects do not close it", async () => {
  using f = recoveryFixture();
  using restored = await restore(f, { bare: true });
  const { recovered, clock } = restored;
  const ends = 200 + SIX_MINUTES;
  const claim = {
    ...(await offerToRunner(recovered, runner, LIFETIME)),
    ...afterRestore,
  };
  const served = await serve(restored);
  try {
    clock.nowMs = ends - 1;
    expect(recovered.quarantine()).toEqual({ active: true, endsAtMs: ends });
    expect(await recovered.claimWork(claim)).toMatchObject({
      ok: false,
      code: CODE,
    });
    expect((await served.epoch()).quarantineActive).toBe(true);
    await expectClosed(served);

    clock.nowMs = ends;
    expect(recovered.quarantine()).toEqual({ active: false, endsAtMs: null });
    expect(await recovered.claimWork(claim)).toMatchObject({ ok: true });
    expect(await served.epoch()).toMatchObject({
      quarantineActive: false,
      quarantineEndsAtMs: null,
    });
    await expectOpen(served);

    // Consumed at the deadline itself, so it is not a restored effect.
    const consume = await reserveClaimed(recovered, claim, LIFETIME);
    expect(await recovered.consumeEffect(consume)).toMatchObject({ ok: true });
    expect(recovered.quarantine()).toEqual({ active: false, endsAtMs: null });
    await expectOpen(served);
  } finally {
    expect(await served.stop()).toEqual({ ok: true, value: undefined });
  }
});

test.each([
  ["launch", "possibly-started"],
  ["launch", "running"],
  ["pr.merge", "possibly-sent"],
])(
  "a backup written under a faster clock holds its %s effect in %s",
  async (kind, status) => {
    using f = recoveryFixture();
    const ahead = 1_000_000;
    using restored = await restore(f, {
      hubMs: ahead,
      backupAfter: true,
      edit: (backup) =>
        backup.run("UPDATE effect SET effect_kind=?,status=?", [kind, status]),
    });
    const { recovered, clock } = restored;
    const served = await serve(restored);
    try {
      for (const nowMs of [200 + SIX_MINUTES, ahead]) {
        clock.nowMs = nowMs;
        expect(recovered.quarantine()).toEqual({
          active: true,
          endsAtMs: ahead + 1,
        });
        await expectClosed(served);
      }
      clock.nowMs = ahead + 1;
      expect(recovered.quarantine()).toEqual({ active: true, endsAtMs: null });
      expect(await storageRefusal(restored)).toBe(CODE);
      await expectClosed(served);

      expect(await settle(restored, "escalate")).toMatchObject({ ok: true });
      expect(recovered.quarantine()).toEqual({ active: false, endsAtMs: null });
      await expectOpen(served);
    } finally {
      expect(await served.stop()).toEqual({ ok: true, value: undefined });
    }
  },
);

test("a restored reservation expires before admissions reopen, also under a faster clock", async () => {
  using f = recoveryFixture();
  const ahead = 1_000_000;
  const ends = ahead + 60_000;
  using restored = await restore(f, {
    hubMs: ahead,
    effect: false,
    backupAfter: true,
  });
  const { recovered } = restored;
  restored.clock.nowMs = ends - 1;
  expect(recovered.quarantine()).toEqual({ active: true, endsAtMs: ends });
  expect(await storageRefusal(restored)).toBe(CODE);
  restored.clock.nowMs = ends;
  expect(recovered.quarantine()).toEqual({ active: false, endsAtMs: null });
  expect(await storageRefusal(restored)).toBe("reservation-expired");
});

test("a restart after the deadline keeps holding an effect nobody examined", async () => {
  using f = recoveryFixture();
  using restored = await restore(f);
  const { recovered, clock, databasePath } = restored;
  clock.nowMs = 200 + SIX_MINUTES;
  const restarted = await storage.recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: recovered.fence,
      reason: "reconcile",
      now: clock.now,
    },
  );
  if (!restarted.ok) throw new Error(restarted.code);
  using next = restarted.value;
  const reopened = { ...restored, recovered: next };
  expect(next.quarantine()).toEqual({ active: true, endsAtMs: null });
  expect(await storageRefusal(reopened)).toBe(CODE);
  expect(await settle(reopened, "escalate")).toMatchObject({ ok: true });
  expect(next.quarantine()).toEqual({ active: false, endsAtMs: null });
});

test("a lease renewal during quarantine is answered for each lease and extends nothing", async () => {
  using f = recoveryFixture();
  ownerEnrollment(
    f.db,
    {
      ...grant,
      subject: runner.hostId,
      incarnation: runner.boot,
      expiresAtMs: LIFETIME,
    },
    "sample/widgets",
  );
  using restored = await restore(f, { effect: false, ownerLease: true });
  const { clock, databasePath } = restored;
  const served = await serve(restored);
  const stored = () => {
    using reader = databaseAt(databasePath, { readonly: true });
    return {
      attempts: reader.query("SELECT * FROM attempt ORDER BY work_id").all(),
      owners: reader.query("SELECT * FROM owner_lease ORDER BY repo").all(),
    };
  };
  try {
    const before = stored();
    expect(before.attempts).not.toEqual([]);
    expect(before.owners).not.toEqual([]);
    clock.nowMs = 5_000;
    const reply = await served.renew({
      id: "renew",
      kind: "lease.renew",
      v: 1,
      payload: {
        leases: [
          { leaseId: "e".repeat(32), workId: "work-order", attempt: 1 },
          { leaseId: "d".repeat(32), workId: "other-order", attempt: 2 },
        ],
        ownerLeases: [
          {
            ownerLeaseId: "9".repeat(32),
            repo: "sample/widgets",
            ownerGeneration: 1,
          },
        ],
      },
    });
    expect(reply.status).toBe(200);
    expect(result(reply)).toMatchObject({
      kind: "lease.renewed",
      replyTo: "renew",
      payload: {
        serverTimeMs: 5_000,
        results: [
          { leaseId: "e".repeat(32), status: CODE },
          { leaseId: "d".repeat(32), status: CODE },
        ],
        ownerResults: [{ ownerLeaseId: "9".repeat(32), status: CODE }],
      },
    });
    expect(stored()).toEqual(before);
  } finally {
    expect(await served.stop()).toEqual({ ok: true, value: undefined });
  }
});
