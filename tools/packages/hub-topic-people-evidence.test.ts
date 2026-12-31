// Topic person evidence, interrupted writes and damaged joins on SQLite and PostgreSQL 18.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryFence,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import { syncSqliteRecoveryCopy } from "../../packages/hub/src/recovery-log/sqlite-file.ts";
import { connect } from "../../packages/hub/src/storage/connection.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { recoverPostgresStorage } from "../../packages/hub/src/storage/postgres/recovery-store.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import { topicPersonObject } from "../../packages/hub/src/storage/topic-person-schema.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import { initial } from "../design/hub-storage-recovery-fixture.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  ALICE_PRINCIPAL,
  BOB_PRINCIPAL,
  assertValidTopicPersonNumber,
  postgresHubAndLog,
} from "./hub-topic-people-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import {
  runNoReuseOnMissingEvidencePostgres,
  runNoReuseOnMissingEvidenceSqlite,
} from "./hub-topic-people-r2-cases.ts";
import {
  runDamagedEntryIsolationPostgres,
  runDamagedEntryIsolationSqlite,
} from "./hub-topic-people-r2-resilience.ts";
import {
  runDamagedEntryRecoveryPostgres,
  runDamagedEntryRecoverySqlite,
} from "./hub-topic-people-r3-damage.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

test("the permanent log alone cannot match person numbers to persons by order or by time on SQLite", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub-order");
  const people = [
    {
      viewer: "front:alice@example.com",
      principal: "front:alice:40example.com",
    },
    { viewer: "front:bob@example.com", principal: "front:bob:40example.com" },
    {
      viewer: "front:carol@example.com",
      principal: "front:carol:40example.com",
    },
    { viewer: "front:dave@example.com", principal: "front:dave:40example.com" },
    { viewer: "front:erin@example.com", principal: "front:erin:40example.com" },
    {
      viewer: "front:frank@example.com",
      principal: "front:frank:40example.com",
    },
  ];
  for (const person of people) {
    await hub.admin.allowViewer({ ...terms, viewer: person.viewer });
  }
  // 1. All 6 sign in sequentially at staggered times -> ZERO topic-person log entries.
  for (const person of people) {
    await hub.viewers.openSession(person.principal);
  }
  const readDirectoryEntries = async () => {
    const tail = await hub.anchor.readTail({
      ...hub.hub.fence,
      partition: "directory",
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    });
    expect(tail.ok).toBe(true);
    if (!tail.ok) throw new Error(tail.code);
    return tail.value.entries.map((entry) => ({
      seq: entry.seq,
      text: new TextDecoder().decode(entry.payload),
    }));
  };
  const beforeBind = await readDirectoryEntries();
  let expectedDirCount = beforeBind.length;

  // 2. Bind all 6 in shuffled order interleaved with a sign-in -> ZERO directory entries appended by binding.
  const bindOrder = [3, 0, 5, 1, 4, 2];
  const assigned = new Map<string, string>();
  for (const [idx, who] of bindOrder.entries()) {
    const person = people[who];
    if (!person) throw new Error("missing person");
    const res = await hub.hub.ensureTopicPerson(person.principal);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.code);
    assigned.set(person.principal, res.personNumber);
    expect(await readDirectoryEntries()).toHaveLength(expectedDirCount);
    if (idx === 2 && people[0]) {
      await hub.viewers.openSession(people[0].principal);
      expectedDirCount = (await readDirectoryEntries()).length;
    }
  }

  // 3. Binding 35 more distinct people still appends ZERO directory entries.
  for (let i = 0; i < 35; i += 1) {
    const res = await hub.hub.ensureTopicPerson(
      `front:extra${i}:40example.com`,
    );
    expect(res.ok).toBe(true);
  }
  expect(await readDirectoryEntries()).toHaveLength(expectedDirCount);

  // 4. Erase all 6 joining entries and attack the permanent log alone:
  //    ZERO topic-person entries or person numbers exist anywhere in directory.
  for (const num of assigned.values()) {
    expect((await hub.hub.removeTopicPerson(num)).ok).toBe(true);
  }
  const finalDir = await readDirectoryEntries();
  expect(finalDir).toHaveLength(expectedDirCount);
  const allDirText = finalDir.map((e) => e.text).join("\n");
  for (const num of assigned.values()) {
    expect(allDirText).not.toContain(num);
  }
});

test.skipIf(!address)(
  "the permanent log alone cannot match person numbers to persons by order or by time on PostgreSQL",
  async () => {
    await using env = await postgresHubAndLog(address ?? "");
    const principals = [
      "front:alice:40example.com",
      "front:bob:40example.com",
      "front:carol:40example.com",
      "front:dave:40example.com",
      "front:erin:40example.com",
      "front:frank:40example.com",
    ];
    using hub = await env.open("reconcile", initial);
    const assigned = new Map<string, string>();
    for (const principal of principals) {
      const res = await hub.ensureTopicPerson(principal);
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.code);
      assigned.set(principal, res.personNumber);
    }
    for (let i = 0; i < 35; i += 1) {
      expect(
        (await hub.ensureTopicPerson(`front:pgextra${i}:40example.com`)).ok,
      ).toBe(true);
    }
    for (const num of assigned.values()) {
      expect((await hub.removeTopicPerson(num)).ok).toBe(true);
    }
    const entries = await env.recDb.owner<{ seq: bigint; bytes: Uint8Array }[]>`
      SELECT e.seq,p.bytes FROM public.recovery_entry e
      JOIN public.recovery_payload p ON p.instance_id=e.instance_id AND p.digest=e.payload_digest
      WHERE e.p='directory' ORDER BY e.seq`;
    // Binding and erasing append ZERO directory recovery_entry rows.
    expect(entries).toHaveLength(0);
    await hub.stop();
  },
  60_000,
);

test("storeEvidence is write-once, replicates synchronously to the SQLite copy, and survives crashes between log and local state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-tp-crash-"));
  try {
    const dbPath = join(dir, "hub.sqlite");
    const logPath = join(dir, "log.sqlite");
    const copyPath = join(dir, "log-copy.sqlite");
    const config = { databasePath: dbPath, instance };
    provision(config);
    {
      const { sqlite } = connect(config);
      try {
        sqlite.run("UPDATE instance_root SET quarantine_until=1");
      } finally {
        sqlite.close();
      }
    }
    createSqliteRecoveryLog(logPath, instance.instanceId, [
      "directory",
      "work",
    ]);
    createSqliteRecoveryCopy(logPath, copyPath);

    // 1. Crash right after log.storeEvidence commits (before caller sees reply):
    // reconcile + hydrate recovers Alice -> N1 so retry never binds a second number.
    let fence1: RecoveryFence;
    {
      using log = openSqliteRecoveryLog(logPath, { copyPath });
      using coord = openSqliteRecoveryCoordinator(logPath, { copyPath });
      const crashOnStoreLog = {
        ...log,
        storeEvidence: async (
          expected: typeof initial,
          evidence: Parameters<typeof log.storeEvidence>[1],
        ) => {
          const committed = await log.storeEvidence(expected, evidence);
          expect(committed.ok).toBe(true);
          return { ok: false as const, code: "unavailable" as const };
        },
      };
      const opened = await recoverHubStorage(config, {
        log: crashOnStoreLog,
        coordinator: coord,
        expectedFence: initial,
        reason: "reconcile",
        now: () => 1_000,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.code);
      using hub = opened.value;
      const interrupted = await hub.ensureTopicPerson(ALICE_PRINCIPAL);
      expect(interrupted.ok).toBe(false);
      fence1 = hub.fence;
      await hub.stop();
    }

    // Reconcile after crash: Alice ALREADY has N1; retry returns changed:false with same N1!
    let aliceNum: string;
    let fence2: RecoveryFence;
    {
      using log = openSqliteRecoveryLog(logPath, { copyPath });
      using coord = openSqliteRecoveryCoordinator(logPath, { copyPath });
      const opened = await recoverHubStorage(config, {
        log,
        coordinator: coord,
        expectedFence: fence1,
        reason: "reconcile",
        now: () => 2_000,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.code);
      using hub = opened.value;
      const found = await hub.findTopicPerson(ALICE_PRINCIPAL);
      expect(found.ok).toBe(true);
      if (!found.ok) throw new Error(found.code);
      assertValidTopicPersonNumber(found.value);
      aliceNum = found.value;
      const retried = await hub.ensureTopicPerson(ALICE_PRINCIPAL);
      expect(retried).toEqual({
        ok: true,
        changed: false,
        personNumber: aliceNum,
      });

      // Synchronous copy holds the binding immediately.
      using copyLog = openSqliteRecoveryLog(copyPath);
      const copied = await copyLog.readEvidence(hub.fence, {
        objectId: topicPersonObject(aliceNum),
        revision: 1,
      });
      expect(copied.ok).toBe(true);
      if (copied.ok) expect(copied.value).toBeDefined();

      // Write-once: attempting to overwrite Alice's slot with Bob is refused.
      const bobBytes = new TextEncoder().encode(
        JSON.stringify({
          personNumber: aliceNum,
          principalId: BOB_PRINCIPAL,
          salt: "1".repeat(32),
          v: 1,
        }),
      );
      const overwrite = await log.storeEvidence(hub.fence, {
        objectId: topicPersonObject(aliceNum),
        revision: 1,
        digest: digestBytes(bobBytes),
        bytes: bobBytes,
      });
      expect(overwrite).toEqual({ ok: false, code: "payload-digest-mismatch" });

      // Post-purge refusal: once removed, storeEvidence returns evidence-purged.
      expect((await hub.removeTopicPerson(aliceNum)).ok).toBe(true);
      const afterPurge = await log.storeEvidence(hub.fence, {
        objectId: topicPersonObject(aliceNum),
        revision: 1,
        digest: digestBytes(bobBytes),
        bytes: bobBytes,
      });
      expect(afterPurge).toEqual({ ok: false, code: "evidence-purged" });
      fence2 = hub.fence;
      await hub.stop();
    }

    // Copy stays whole and syncable after standalone storeEvidence + purge.
    syncSqliteRecoveryCopy(logPath, copyPath);
    using verifyCoord = openSqliteRecoveryCoordinator(copyPath);
    expect(await verifyCoord.readCoordinator(instance.instanceId)).toEqual({
      ok: true,
      value: fence2,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!address)(
  "storeEvidence is write-once and survives interrupted binding on PostgreSQL 18",
  async () => {
    await using env = await postgresHubAndLog(address ?? "");
    // Crash right after log.storeEvidence commits on PostgreSQL 18 (sb|sync).
    let fence1: RecoveryFence;
    {
      const crashOnStoreLog = {
        ...env.log,
        storeEvidence: async (
          expected: typeof initial,
          evidence: Parameters<typeof env.log.storeEvidence>[1],
        ) => {
          const committed = await env.log.storeEvidence(expected, evidence);
          expect(committed.ok).toBe(true);
          return { ok: false as const, code: "unavailable" as const };
        },
      };
      const opened = await recoverPostgresStorage(
        { url: env.hubDb.url.href, instance, timeoutMs: 5_000 },
        {
          log: crashOnStoreLog,
          coordinator: env.coordinator,
          expectedFence: initial,
          reason: "reconcile",
          now: () => 1_000,
        },
      );
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.code);
      using hub = opened.value;
      const interrupted = await hub.ensureTopicPerson(ALICE_PRINCIPAL);
      expect(interrupted.ok).toBe(false);
      fence1 = hub.fence;
      await hub.stop();
    }

    using hub = await env.open("reconcile", fence1);
    const found = await hub.findTopicPerson(ALICE_PRINCIPAL);
    expect(found.ok).toBe(true);
    if (!found.ok) throw new Error(found.code);
    assertValidTopicPersonNumber(found.value);
    const aliceNum = found.value;
    expect(await hub.ensureTopicPerson(ALICE_PRINCIPAL)).toEqual({
      ok: true,
      changed: false,
      personNumber: aliceNum,
    });

    // Write-once refusal on PostgreSQL 18.
    const bobBytes = new TextEncoder().encode(
      JSON.stringify({
        personNumber: aliceNum,
        principalId: BOB_PRINCIPAL,
        salt: "2".repeat(32),
        v: 1,
      }),
    );
    expect(
      await env.log.storeEvidence(hub.fence, {
        objectId: topicPersonObject(aliceNum),
        revision: 1,
        digest: digestBytes(bobBytes),
        bytes: bobBytes,
      }),
    ).toEqual({ ok: false, code: "payload-digest-mismatch" });

    // Post-purge refusal on PostgreSQL 18.
    expect((await hub.removeTopicPerson(aliceNum)).ok).toBe(true);
    expect(
      await env.log.storeEvidence(hub.fence, {
        objectId: topicPersonObject(aliceNum),
        revision: 1,
        digest: digestBytes(bobBytes),
        bytes: bobBytes,
      }),
    ).toEqual({ ok: false, code: "evidence-purged" });
    await hub.stop();
  },
  60_000,
);

test("a missing joining entry does not free its number for a second person on SQLite (restore and without restore)", () =>
  runNoReuseOnMissingEvidenceSqlite());

test.skipIf(!address)(
  "a missing joining entry does not free its number for a second person on PostgreSQL (restore and without restore)",
  () => runNoReuseOnMissingEvidencePostgres(address ?? ""),
  60_000,
);

test("one damaged joining entry concerns only its person and grants nobody access on SQLite", () =>
  runDamagedEntryIsolationSqlite());

test.skipIf(!address)(
  "one damaged joining entry concerns only its person and grants nobody access on PostgreSQL",
  () => runDamagedEntryIsolationPostgres(address ?? ""),
  60_000,
);

test("a damaged joining entry blocks new numbers and unbound lookups until repaired or removed on SQLite", () =>
  runDamagedEntryRecoverySqlite());

test.skipIf(!address)(
  "a damaged joining entry blocks new numbers and unbound lookups until repaired or removed on PostgreSQL",
  () => runDamagedEntryRecoveryPostgres(address ?? ""),
  60_000,
);
