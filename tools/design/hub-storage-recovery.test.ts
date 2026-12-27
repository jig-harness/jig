import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { recoverAuthority } from "../../packages/hub/src/program/recovery.ts";
import { startHub } from "../../packages/hub/src/server.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import { expectSpawnKilled } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  burnAttestationBytes,
  canonicalDigest,
} from "../../packages/protocol/src/effect-journal.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import type { LocalBurnAttestation } from "../../packages/protocol/src/contract/entry.ts";
import { expect, test } from "bun:test";
import * as storage from "../../packages/hub/src/storage/index.ts";
import {
  assignment,
  grant,
  databaseAt,
  onPostgres,
} from "./hub-storage-fixture.ts";
import {
  chainLink,
  CONFIRMED_APPEND_WAIT_MS,
  initial,
  invocationId,
  journal,
  offerToRunner,
  otherEffect,
  recoveryFixture,
  reservationId,
  reserveLaunch,
} from "./hub-storage-recovery-fixture.ts";
import { join } from "node:path";
import { damageLog } from "../packages/recovery-log/local-anchor.ts";

// The program opens the real SQLite database. The PostgreSQL startup test
// lives alongside the PostgreSQL recovery-log fixtures.
test.skipIf(onPostgres)(
  "startup refuses damage below a checkpoint after rehearsal",
  async () => {
    using f = recoveryFixture();
    const failures: unknown[] = [];
    const start = (beforeFence?: () => Promise<void>) =>
      recoverAuthority(
        {
          log: f.anchor,
          coordinator: f.anchor,
          onFailure: (...failure) => failures.push(failure),
          ...(beforeFence ? { beforeFence } : {}),
        },
        f.config,
        createSystemClock(),
        "reconcile",
      );
    const { authority } = await start();
    try {
      for (const revision of [1, 2])
        expect(
          await authority.recordDirectoryGrant({ ...grant, revision }),
        ).toMatchObject({
          ok: true,
          changed: true,
        });
    } finally {
      await authority.stop();
    }
    await expect(
      start(async () => {
        expect(
          damageLog(
            join(f.dir, "anchor.sqlite"),
            `UPDATE recovery_payload SET bytes=X'00' WHERE digest =
              (SELECT payload_digest FROM recovery_entry WHERE p='directory' AND seq=1)`,
          ),
        ).toBe(1);
      }).then(async ({ authority }) => authority.stop()),
    ).rejects.toMatchObject({
      code: "recovery-unsafe",
    });
    expect(failures).toEqual([
      [
        expect.objectContaining({ code: "payload-digest-mismatch", seq: 1 }),
        { partition: "directory", seq: 1 },
      ],
    ]);
  },
);

test("recovers a confirmed directory decision after the local COMMIT fails", async () => {
  using f = recoveryFixture();
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.code);
  using original = opened.value;
  f.db.exec(`
    CREATE TABLE fail_commit (p TEXT REFERENCES partition_head(p) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_head_commit AFTER UPDATE ON partition_head BEGIN
      INSERT INTO fail_commit VALUES ('absent');
    END;
  `);
  expect(await original.recordDirectoryGrant(grant)).toMatchObject({
    ok: false,
    code: "recovery-paused",
  });
  expect(original.partitionHead("directory")?.sequence).toBe(0);
  expect(await original.recordDirectoryGrant(grant)).toMatchObject({
    ok: false,
    code: "recovery-paused",
  });
  f.db.exec("DROP TRIGGER fail_head_commit; DROP TABLE fail_commit");
  const recovered = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: original.fence,
    reason: "reconcile",
  });
  expect(recovered.ok).toBe(true);
  if (!recovered.ok) throw new Error(recovered.code);
  using replacement = recovered.value;
  expect(replacement.partitionHead("directory")?.sequence).toBe(1);
  expect(await replacement.recordDirectoryGrant(grant)).toEqual({
    ok: true,
    changed: false,
  });
  expect(f.db.query("SELECT count(*) AS n FROM access_revision").get()).toEqual(
    {
      n: 1,
    },
  );
});

test("replays a claim before offer freshness and checks current access first", async () => {
  using f = recoveryFixture();
  let clock = 200;
  const outcome = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => clock,
  });
  if (!outcome.ok) throw new Error(outcome.code);
  using hub = outcome.value;
  const claim = await offerToRunner(hub);
  const first = await hub.claimWork(claim);
  clock = 550;
  expect(first).toMatchObject({
    ok: true,
    changed: true,
    value: { leaseId: claim.leaseId },
  });
  const head = hub.partitionHead("work");
  expect(
    await hub.claimWork({
      ...claim,
      nowMs: clock,
      leaseId: "unused-server-value",
    }),
  ).toMatchObject({
    ok: true,
    changed: false,
    value: first.ok && "value" in first ? first.value : undefined,
  });
  expect(hub.partitionHead("work")).toEqual(head);
  expect(
    await hub.claimWork({ ...claim, expectedEvidenceRevision: 2 }),
  ).toMatchObject({
    ok: false,
    code: "key-reused",
    status: 409,
  });
  expect(
    await hub.recordDirectoryGrant({ ...grant, revision: 2, enabled: false }),
  ).toEqual({ ok: true, changed: true });
  expect(await hub.claimWork(claim)).toMatchObject({
    ok: false,
    code: "grant-stale",
    status: 403,
  });
  expect(f.db.query("SELECT retain_until FROM replay").all()).toEqual([
    { retain_until: null },
  ]);
});

test("recovers a confirmed consume after a failed COMMIT without issuing a replacement receipt", async () => {
  using f = recoveryFixture();
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => 200,
  });
  if (!opened.ok) throw new Error(opened.code);
  using original = opened.value;
  const consume = await reserveLaunch(original);
  const before = original.partitionHead("work");
  f.db.exec(`
    CREATE TABLE fail_commit (p TEXT REFERENCES partition_head(p) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_head_commit AFTER UPDATE ON partition_head BEGIN
      INSERT INTO fail_commit VALUES ('absent');
    END;
  `);
  expect(await original.consumeEffect(consume)).toMatchObject({
    ok: false,
    code: "recovery-paused",
  });
  expect(await original.sign(() => "must not sign")).toEqual({
    ok: false,
    code: "unavailable",
  });
  expect(original.partitionHead("work")).toEqual(before);
  f.db.exec("DROP TRIGGER fail_head_commit; DROP TABLE fail_commit");
  const openedAgain = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: original.fence,
    reason: "reconcile",
    now: () => 200,
  });
  if (!openedAgain.ok) throw new Error(openedAgain.code);
  using recovered = openedAgain.value;
  expect(recovered.partitionHead("work")?.sequence).toBe(
    (before?.sequence ?? -100) + 1,
  );
  expect(
    await recovered.consumeEffect({ ...consume, id: "new-message" }),
  ).toMatchObject({ ok: false, code: "already-consumed", status: 409 });
  expect(f.db.query("SELECT invocation FROM spent_admission").all()).toEqual([
    { invocation: invocationId },
  ]);
  expect(f.db.query("SELECT status FROM effect").all()).toEqual([
    { status: "possibly-started" },
  ]);
});

test("checks burn proof links and signatures and permits one re-sign against the advanced tip", async () => {
  using f = recoveryFixture();
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => 220,
  });
  if (!opened.ok) throw new Error(opened.code);
  using hub = opened.value;
  const first = await reserveLaunch(hub);
  const admitted = await hub.consumeEffect(first);
  expect(admitted).toMatchObject({ ok: true, changed: true });
  if (!admitted.ok) throw new Error(admitted.code);
  expect(await hub.signAdmission(admitted.value, () => "signed")).toEqual({
    ok: true,
    value: "signed",
  });
  expect(await hub.signAdmission(admitted.value, () => "duplicate")).toEqual({
    ok: false,
    code: "duplicate-operation",
  });
  const secondId = "c".repeat(32);
  const secondInvocation = "d".repeat(32);
  const effect = {
    ...otherEffect,
    workId: first.workId,
    attempt: first.attempt,
  } as const;
  expect(
    await hub.reserveEffect({
      ...first,
      ...effect,
      id: "second-reserve",
      idempotencyKey: "second-reserve-key",
      reservationId: secondId,
      effectDigest: canonicalDigest(effect),
      exclusiveTargets: [assignment],
      evidenceDeadlineAtMs: 890,
    }),
  ).toMatchObject({ ok: true, changed: true });
  const pending = first.anchorExtension[0];
  if (!pending) throw new Error("Missing initial consume-pending link");
  const burned = chainLink(2, pending.entryDigest, "burned-unused");
  const later = chainLink(
    3,
    burned.entryDigest,
    "consume-pending",
    secondId,
    secondInvocation,
  );
  const key = generateKeyPairSync("ed25519");
  const base = {
    kind: "local-burn-attestation",
    ...journal,
    reservationId,
    invocationId,
    baseAnchorSeq: 1,
    baseAnchorDigest: pending.entryDigest,
    anchoredTipSeq: 1,
    anchoredTipDigest: pending.entryDigest,
    journalSeq: 2,
    journalPrevDigest: pending.entryDigest,
    checkpointKind: "os-monotonic-counter",
    checkpointSeq: 2,
    checkpointTipDigest: burned.entryDigest,
    chainProof: [burned],
    burnedAtMs: burned.recordedAtMs,
  } as const;
  const attest = (
    proof: Omit<LocalBurnAttestation, "signature">,
  ): LocalBurnAttestation => ({
    ...proof,
    signature: sign(null, burnAttestationBytes(proof), key.privateKey).toString(
      "base64url",
    ),
  });
  const input = {
    ...first,
    id: "first-burn",
    idempotencyKey: "first-burn-key",
    publicKey: key.publicKey,
    proof: attest({ ...base, chainProof: [burned] }),
  };
  const invalid = {
    ...input,
    proof: {
      ...input.proof,
      signature: Buffer.alloc(64).toString("base64url"),
    },
  };
  expect(await hub.reconcileLocalBurn(invalid)).toMatchObject({
    ok: false,
    code: "reconciliation-proof-invalid",
  });
  expect(
    await hub.reconcileLocalBurn({
      ...input,
      proof: attest({ ...base, chainProof: [{ ...burned, seq: 3 }] }),
    }),
  ).toMatchObject({ ok: false, code: "reconciliation-proof-invalid" });
  expect(
    await hub.reconcileLocalBurn({
      ...input,
      proof: attest({
        ...base,
        checkpointSeq: 3,
        checkpointTipDigest: later.entryDigest,
        chainProof: [burned],
      }),
    }),
  ).toMatchObject({ ok: false, code: "reconciliation-proof-invalid" });
  expect(
    await hub.reconcileLocalBurn({
      ...input,
      proof: attest({ ...base, checkpointSeq: 258, chainProof: [burned] }),
    }),
  ).toMatchObject({ ok: false, code: "escalation-required" });
  expect(
    await hub.consumeEffect({
      ...first,
      id: "second-consume",
      reservationId: secondId,
      invocationId: secondInvocation,
      journalTipSeq: later.seq,
      journalTipDigest: later.entryDigest,
      anchorExtension: [burned, later],
    }),
  ).toMatchObject({ ok: true, changed: true });
  const raced = await hub.reconcileLocalBurn(input);
  expect(raced).toMatchObject({
    ok: false,
    code: "reconciliation-proof-invalid",
    liveTip: { seq: 3, digest: later.entryDigest },
  });
  const head = hub.partitionHead("work");
  expect(await hub.reconcileLocalBurn(input)).toEqual(raced);
  expect(hub.partitionHead("work")).toEqual(head);
  const resigned = {
    ...input,
    id: "second-burn",
    idempotencyKey: "second-burn-key",
    proof: attest({
      ...base,
      anchoredTipSeq: 3,
      anchoredTipDigest: later.entryDigest,
      checkpointSeq: 3,
      checkpointTipDigest: later.entryDigest,
      chainProof: [burned, later],
    }),
  };
  expect(await hub.reconcileLocalBurn(resigned)).toMatchObject({
    ok: true,
    value: { state: "confirmed-absent" },
  });
  expect(await hub.reconcileLocalBurn(resigned)).toMatchObject({
    ok: true,
    changed: false,
  });
  expect(
    f.db
      .query("SELECT reservation,status FROM effect ORDER BY reservation")
      .all(),
  ).toEqual([
    { reservation: reservationId, status: "confirmed-absent" },
    { reservation: secondId, status: "possibly-sent" },
  ]);
  expect(f.db.query("SELECT seq FROM burn_anchor ORDER BY seq").all()).toEqual(
    [0, 1, 2, 3].map((seq) => ({ seq })),
  );
});

test("applies independent purge markers to a pre-purge backup and retains the unresolved lock", async () => {
  using f = recoveryFixture();
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => 220,
  });
  if (!opened.ok) throw new Error(opened.code);
  using hub = opened.value;
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject({
    ok: true,
    changed: true,
  });
  const evidence = {
    reservationId,
    revision: 1,
    bytes: new TextEncoder().encode("sensitive settlement evidence"),
  };
  expect(await hub.recordEffectEvidence(evidence)).toEqual({
    ok: true,
    changed: true,
  });
  expect(await hub.readEffectEvidence(reservationId, 1)).toEqual({
    ok: true,
    value: evidence.bytes,
  });
  const databasePath = join(f.dir, "backup.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  expect(await hub.purgeEffectEvidence(reservationId, 1)).toEqual({
    ok: true,
    changed: true,
  });
  const next = await storage.recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: hub.fence,
      reason: "restore",
      now: () => 300,
    },
  );
  if (!next.ok) throw new Error(next.code);
  using restored = next.value;
  expect(restored.fence.recoveryEpoch).toBe(1);
  expect(await restored.readEffectEvidence(reservationId, 1)).toEqual({
    ok: true,
    value: undefined,
  });
  expect(await restored.recordEffectEvidence(evidence)).toMatchObject({
    ok: false,
    code: "evidence-purged",
  });
  expect(restored.effectStatus(reservationId)).toMatchObject({
    state: "possibly-started",
    invocationId,
  });
  using local = databaseAt(databasePath, { readonly: true });
  expect(local.query("SELECT through_rev FROM applied_purge").all()).toEqual([
    { through_rev: 1 },
  ]);
  expect(
    local
      .query(
        "SELECT reservation FROM exclusive_target WHERE resource_kind='branch'",
      )
      .get(),
  ).toEqual({ reservation: reservationId });
});

test("a competing recovery fences an append waiting on the old SQLite writer", async () => {
  using f = recoveryFixture();
  using legacy = storage.openHubStorage(f.config);
  const arrived = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const log = {
    ...f.anchor,
    async append(input: Parameters<typeof f.anchor.append>[0]) {
      arrived.resolve();
      await resume.promise;
      return f.anchor.append(input);
    },
  };
  const opened = await storage.recoverHubStorage(f.config, {
    log,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
  });
  if (!opened.ok) throw new Error(opened.code);
  using old = opened.value;
  expect(legacy.recordDirectoryGrant(grant)).toEqual({
    ok: false,
    code: "recovery-paused",
  });
  const writing = old.recordDirectoryGrant(grant);
  let signing: Promise<unknown> | undefined;
  try {
    await arrived.promise;
    expect(old.pendingDirectoryGrants("work")).toEqual([]);
    signing = old.sign(() => "must not sign");
    const raced = await storage.recoverHubStorage(f.config, {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: old.fence,
      reason: "reconcile",
    });
    expect(raced).toEqual({ ok: false, code: "unavailable" });
  } finally {
    resume.resolve();
  }
  expect(await writing).toEqual({ ok: false, code: "recovery-paused" });
  expect(await signing).toEqual({ ok: false, code: "unavailable" });
  const fenced = await f.anchor.readCoordinator(initial.instanceId);
  if (!fenced.ok) throw new Error(fenced.code);
  const recovered = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: fenced.value,
    reason: "reconcile",
  });
  if (!recovered.ok) throw new Error(recovered.code);
  using active = recovered.value;
  expect(active.partitionHead("directory")?.sequence).toBe(0);
  expect(await active.recordDirectoryGrant(grant)).toEqual({
    ok: true,
    changed: true,
  });
});

test("rejects a local operation identity that differs from its verified checkpoint", async () => {
  using f = recoveryFixture();
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
  });
  if (!opened.ok) throw new Error(opened.code);
  using active = opened.value;
  expect(await active.recordDirectoryGrant(grant)).toEqual({
    ok: true,
    changed: true,
  });
  f.db.exec(
    "UPDATE partition_head SET op_id='wrong' WHERE p='directory'; UPDATE recovery_position SET op_id='wrong'",
  );
  const reported: unknown[] = [];
  expect(
    await storage.recoverHubStorage(f.config, {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: active.fence,
      reason: "reconcile",
      onFailure: (error, context) => reported.push({ error, context }),
    }),
  ).toEqual({ ok: false, code: "checkpoint-mismatch" });
  // The report names the partition and the entry that were being checked.
  expect(reported).toHaveLength(1);
  expect(reported[0]).toMatchObject({
    error: { code: "checkpoint-mismatch" },
    context: { partition: "directory", seq: 1 },
  });
});

test("a log entry whose stored decision does not parse is reported with its partition and place", async () => {
  for (const decidedTransition of [
    "{",
    '{"kind":"sqlite-redo-v1","opId":null}',
    '{"kind":"sqlite-redo-v1","opId":null,"serial":0}',
    '{"kind":"sqlite-redo-v1","opId":null,"serial":"1"}',
  ]) {
    using f = recoveryFixture();
    const payload = new Uint8Array([1]);
    expect(
      await f.anchor.append({
        ...initial,
        partition: "work",
        expectedPrevSeq: 0,
        expectedPrevDigest: EMPTY_RECOVERY_CHECKPOINT.digest,
        version: 1,
        opId: "decision",
        retryKey: null,
        payload,
        payloadDigest: digestBytes(payload),
        decidedTransition,
      }),
    ).toMatchObject({ ok: true });
    const reported: unknown[] = [];
    expect(
      await storage.recoverHubStorage(f.config, {
        log: f.anchor,
        coordinator: f.anchor,
        expectedFence: initial,
        reason: "reconcile",
        onFailure: (error, context) => reported.push({ error, context }),
      }),
    ).toEqual({ ok: false, code: "invalid-anchor-evidence" });
    expect(reported).toMatchObject([
      {
        error: { code: "invalid-anchor-evidence" },
        context: { partition: "work", seq: 1 },
      },
    ]);
  }
});

test("a partition the log refuses to add pauses once, naming its empty head", async () => {
  using f = recoveryFixture();
  const reported: unknown[] = [];
  const opened = await storage.recoverHubStorage(f.config, {
    log: {
      ...f.anchor,
      addPartition: async () => ({ ok: false, code: "unavailable" }),
    },
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    onFailure: (...failure) => reported.push(failure),
  });
  if (!opened.ok) throw new Error(opened.code);
  using active = opened.value;
  const partition = storage.hostPartition("new");
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await active.addPartition(partition)).toEqual({
      ok: false,
      code: "recovery-paused",
    });
  expect(reported).toEqual([["unavailable", { partition, seq: 0 }]]);
});

// A killed writer on PostgreSQL: hub-postgres-recovery.test.ts.
test.skipIf(onPostgres)(
  "replays a confirmed directory append after killing its standalone SQLite writer",
  async () => {
    using f = recoveryFixture();
    const moduleUrl = (relative: string) =>
      new URL(relative, import.meta.url).href;
    const script = `
    import { recoverHubStorage } from ${JSON.stringify(moduleUrl("../../packages/hub/src/storage/index.ts"))};
    import { openLocalRecoveryAnchor } from ${JSON.stringify(moduleUrl("../packages/recovery-log/local-anchor.ts"))};
    const { config, path, expectedFence, grant } = await Bun.stdin.json();
    using anchor = openLocalRecoveryAnchor(path);
    process.on("message", () => {});
    const log = { ...anchor, async append(input) {
      const confirmed = await anchor.append(input);
      if (!confirmed.ok) throw new Error(confirmed.code);
      process.send({ opId: input.opId, sequence: confirmed.value.seq });
      return new Promise(() => {});
    } };
    const opened = await recoverHubStorage(config, { log, coordinator: anchor, expectedFence, reason: "reconcile" });
    if (!opened.ok) throw new Error(opened.code);
    using store = opened.value;
    await store.recordDirectoryGrant(grant);
  `;
    const ready = Promise.withResolvers<{ opId: string; sequence: number }>();
    const child = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", "-e", script],
      cwd: f.dir,
      stdout: "pipe",
      stderr: "pipe",
      stdin: new Blob([
        JSON.stringify({
          config: f.config,
          path: join(f.dir, "anchor.sqlite"),
          expectedFence: initial,
          grant,
        }),
      ]),
      ipc(message: { opId: string; sequence: number }) {
        ready.resolve(message);
      },
    });
    const output = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const deadline = setTimeout(
      () => ready.reject(new Error("Writer did not reach confirmed append")),
      CONFIRMED_APPEND_WAIT_MS,
    );
    let confirmed: { opId: string; sequence: number };
    try {
      confirmed = await Promise.race([
        ready.promise,
        child.exited.then(async (status) => {
          const [stdout, stderr] = await output;
          throw new Error(
            `Writer exited ${status} before confirmed append\n${stdout}\n${stderr}`,
          );
        }),
      ]);
      expect(
        f.db
          .query("SELECT applied_seq FROM partition_head WHERE p='directory'")
          .get(),
      ).toEqual({ applied_seq: 0 });
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await child.exited;
    }
    const [stdout, stderr] = await output;
    expectSpawnKilled(
      {
        exitCode: child.signalCode === "SIGKILL" ? null : child.exitCode,
        stdout,
        stderr,
      },
      "uncommitted Hub writer",
    );
    const fence = await f.anchor.readCoordinator(initial.instanceId);
    if (!fence.ok) throw new Error(fence.code);
    const reopened = await storage.recoverHubStorage(f.config, {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: fence.value,
      reason: "reconcile",
    });
    if (!reopened.ok) throw new Error(reopened.code);
    using recovered = reopened.value;
    expect(recovered.partitionHead("directory")).toMatchObject({
      sequence: confirmed.sequence,
      operationId: confirmed.opId,
    });
    expect(await recovered.recordDirectoryGrant(grant)).toEqual({
      ok: true,
      changed: false,
    });
  },
  20_000,
);

test("host reply signing stops at the independent fence and rejects async signers", async () => {
  using f = recoveryFixture();
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
  });
  if (!opened.ok) throw new Error(opened.code);
  using authority = opened.value;
  let asyncSigned = false;
  expect(
    await authority.sign(async () => {
      asyncSigned = true;
    }),
  ).toEqual({ ok: false, code: "invalid-input" });
  expect(asyncSigned).toBe(false);
  const address = { hostname: "127.0.0.1", port: 0 };
  const digest = "f".repeat(64);
  const server = await startHub({
    instanceId: initial.instanceId,
    recoveryEpoch: authority.fence.recoveryEpoch,
    authority,
    signingKey: generateKeyPairSync("ed25519").privateKey,
    listeners: { host: address, feed: address, webhooks: address },
    startup: {
      schemaVersion: HUB_SCHEMA_VERSION,
      expectedManifestDigest: digest,
      expectedPackageDigest: digest,
      packageDigest: digest,
      recovery: {
        local: EMPTY_RECOVERY_CHECKPOINT,
        anchor: EMPTY_RECOVERY_CHECKPOINT,
        recoveryEpoch: authority.fence.recoveryEpoch,
        quarantineEndsAtMs: null,
      },
    },
  });
  if (!server.ok) throw new Error(server.failure.code);
  try {
    const epoch = () =>
      fetch(new URL("/v1/epoch", server.value.listeners.host), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "epoch-request",
          kind: "epoch.fetch",
          v: 1,
          payload: {
            challenge: Buffer.from("authorized-storage-test").toString(
              "base64url",
            ),
          },
        }),
        signal: AbortSignal.timeout(3_000),
      });
    const active = await epoch();
    expect(active.status).toBe(200);
    expect(active.headers.get("X-Jig-Signature")).not.toBeNull();
    await active.json();
    expect(
      await f.anchor.advanceFence(authority.fence, "reconcile"),
    ).toMatchObject({ ok: true });
    const stale = await epoch();
    expect(stale.status).toBe(503);
    expect(stale.headers.get("X-Jig-Signature")).toBeNull();
    expect(await stale.json()).toMatchObject({
      payload: { code: "recovery-paused" },
    });
  } finally {
    expect(await server.value.stop()).toEqual({ ok: true, value: undefined });
  }
});

test("replays interleaved directory, source and work decisions from a genesis backup", async () => {
  using f = recoveryFixture();
  const databasePath = join(f.dir, "genesis.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => 200,
  });
  if (!opened.ok) throw new Error(opened.code);
  using hub = opened.value;
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject({ ok: true });
  const next = await storage.recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: hub.fence,
      reason: "restore",
      now: () => 200,
    },
  );
  if (!next.ok) throw new Error(next.code);
  using recovered = next.value;
  expect(recovered.effectStatus(consume.reservationId)).toEqual(
    hub.effectStatus(consume.reservationId),
  );
  expect(await recovered.consumeEffect(consume)).toMatchObject({
    ok: false,
    code: "grant-stale",
  });
  // A host that learned the new authority generation waits out the quarantine.
  expect(
    await recovered.consumeEffect({ ...consume, authorityGeneration: 2 }),
  ).toMatchObject({ ok: false, code: "quarantine-active" });
  using restored = databaseAt(databasePath, { readonly: true });
  for (const statement of [
    "SELECT * FROM partition_head ORDER BY p",
    "SELECT * FROM access_revision ORDER BY p,subject",
    "SELECT * FROM work_input ORDER BY source_p,target",
    "SELECT * FROM replay ORDER BY operation,retry_key",
    "SELECT * FROM exclusive_target ORDER BY resource_kind,resource_id",
    "SELECT * FROM spent_admission",
  ])
    expect(restored.query(statement).all()).toEqual(
      f.db.query(statement).all(),
    );
});
