// Round-3 test cases for #5702: a damaged joining entry blocks new bindings
// and unbound lookups (never giving its owner a second number or a false empty
// topic list) while intact people keep serving, and recovers after repair +
// restart or removeTopicPerson without a restart (SQLite & PostgreSQL 18).
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryFence,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  adoptRehearsalCopy,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import {
  connect,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { openPostgresStorage } from "../../packages/hub/src/storage/postgres/connection.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/recovered.ts";
import {
  generateTopicPersonId,
  generateTopicSessionId,
  topicPersonObject,
} from "../../packages/hub/src/storage/topic-person-schema.ts";
import { topicViewerReads } from "../../packages/hub/src/storage/topics-reads.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import {
  postgresHubAndLog,
  testWriteTopicRowsSqlite,
} from "./hub-topic-people-fixture.ts";
import {
  createSqliteEnv,
  ensureOne,
  makeEvidenceRowBytes,
  openPgReconcile,
  openSqliteAt,
} from "./hub-topic-people-r2-cases.ts";
import {
  expectDamagedRefusal,
  writePostgresTopicRowsFor,
} from "./hub-topic-people-r2-resilience.ts";

async function assertBlockedWhileDamaged(
  hub: RecoveredHubStorage,
  db: Queries,
  p1: string,
  n1: string,
  p2: string,
  n2: string,
  newcomer: string,
  expectedCode: "payload-digest-mismatch" | "invalid-anchor-evidence",
): Promise<void> {
  const reads = topicViewerReads(db, (p) => hub.findTopicPerson(p));
  expect(await hub.findTopicPerson(p1)).toEqual({
    ok: false,
    code: expectedCode,
  });
  expect(await reads.waitingTopicAsks(p1)).toEqual({
    ok: false,
    code: expectedCode,
  });
  expectDamagedRefusal(await hub.ensureTopicPerson(p1), topicPersonObject(n1));
  expect(await hub.findTopicPerson(p2)).toEqual({ ok: true, value: n2 });
  expect(await hub.ensureTopicPerson(p2)).toEqual({
    ok: true,
    changed: false,
    personNumber: n2,
  });
  expect(await hub.findTopicPerson(newcomer)).toEqual({
    ok: false,
    code: expectedCode,
  });
  expectDamagedRefusal(
    await hub.ensureTopicPerson(newcomer),
    topicPersonObject(n1),
  );
}

async function assertRepairedState(
  hub: RecoveredHubStorage,
  db: Queries,
  p1: string,
  n1: string,
  n2: string,
  newcomer: string,
): Promise<void> {
  expect(await hub.findTopicPerson(p1)).toEqual({ ok: true, value: n1 });
  expect(await hub.ensureTopicPerson(p1)).toEqual({
    ok: true,
    changed: false,
    personNumber: n1,
  });
  const asks = await topicViewerReads(db, (p) =>
    hub.findTopicPerson(p),
  ).waitingTopicAsks(p1);
  expect(asks.ok).toBe(true);
  if (asks.ok) expect(asks.value.map((a) => a.askId)).toEqual(["a-open"]);
  const n3 = await ensureOne(hub, newcomer);
  expect(n3).not.toBe(n1);
  expect(n3).not.toBe(n2);
}

async function assertRemovedUnblocksWithoutRestart(
  hub: RecoveredHubStorage,
  n1: string,
  p1: string,
  newcomer: string,
): Promise<void> {
  expectDamagedRefusal(
    await hub.ensureTopicPerson(newcomer),
    topicPersonObject(n1),
  );
  expect((await hub.removeTopicPerson(n1)).ok).toBe(true);
  expect(await hub.findTopicPerson(newcomer)).toEqual({
    ok: true,
    value: undefined,
  });
  const fresh = await ensureOne(hub, newcomer);
  expect(fresh).not.toBe(n1);
  expect(await hub.findTopicPerson(p1)).toEqual({
    ok: true,
    value: undefined,
  });
}

async function assertDoubledClearsWithoutRestart(
  hub: RecoveredHubStorage,
  p2: string,
  n2: string,
  dupNum: string,
  newcomer: string,
  otherDamagedNum?: string,
): Promise<void> {
  expect(await hub.findTopicPerson(p2)).toEqual({
    ok: false,
    code: "invalid-anchor-evidence",
  });
  const ownRefused = await hub.ensureTopicPerson(p2);
  expect(ownRefused.ok).toBe(false);
  if (!ownRefused.ok && ownRefused.code === "damaged-joining-entry") {
    expect(ownRefused.reason).toContain(topicPersonObject(n2));
    expect(ownRefused.reason).toContain(topicPersonObject(dupNum));
    expect(ownRefused.reason).toContain("loses");
    if (otherDamagedNum) {
      expect(ownRefused.reason).not.toContain(
        topicPersonObject(otherDamagedNum),
      );
    }
  }
  expectDamagedRefusal(
    await hub.ensureTopicPerson(newcomer),
    topicPersonObject(dupNum),
  );
  expect((await hub.removeTopicPerson(dupNum)).ok).toBe(true);
  expect(await hub.findTopicPerson(p2)).toEqual({ ok: true, value: n2 });
  if (!otherDamagedNum) {
    expect(await ensureOne(hub, newcomer)).not.toBe(dupNum);
  }
}

function updateSqliteEvidence(
  paths: readonly string[],
  objectId: string,
  bytes: Uint8Array,
  digest: string,
): void {
  for (const file of paths) {
    using d = new Database(file, { readwrite: true });
    d.run("UPDATE recovery_evidence SET bytes=?,digest=? WHERE object_id=?", [
      bytes,
      digest,
      objectId,
    ]);
    d.run("PRAGMA wal_checkpoint(TRUNCATE)");
    adoptRehearsalCopy(file);
  }
}

function insertSqliteEvidence(
  paths: readonly string[],
  row: ReturnType<typeof makeEvidenceRowBytes>,
): void {
  for (const file of paths) {
    using d = new Database(file, { readwrite: true });
    d.run("INSERT INTO recovery_evidence VALUES (?,?,1,?,?)", [
      instance.instanceId,
      row.objectId,
      row.digest,
      row.bytes,
    ]);
    d.run("PRAGMA wal_checkpoint(TRUNCATE)");
    adoptRehearsalCopy(file);
  }
}

async function seedTwoSqlitePeople(
  env: ReturnType<typeof createSqliteEnv>,
  p1: string,
  p2: string,
): Promise<[string, string]> {
  const first = await openSqliteAt(env.config, env.logPath, {
    copyPath: env.copyPath,
  });
  const n1 = await ensureOne(first.hub, p1);
  const n2 = await ensureOne(first.hub, p2);
  await first.close();
  return [n1, n2];
}

async function runFlippedByteSqlite(withCopy: boolean): Promise<void> {
  const env = createSqliteEnv(
    `jig-tp-flip-${withCopy ? "cp" : "nc"}-`,
    withCopy,
  );
  const p1 = "front:flip1:40example.com";
  const p2 = "front:flip2:40example.com";
  try {
    const [n1, n2] = await seedTwoSqlitePeople(env, p1, p2);
    {
      using d = new Database(env.logPath, { readwrite: true });
      d.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    const raw = readFileSync(env.logPath);
    const at = raw.indexOf(p1);
    expect(at).toBeGreaterThan(0);
    raw[at + 6] = (raw[at + 6] ?? 0) ^ 1;
    writeFileSync(env.logPath, raw);
    adoptRehearsalCopy(env.logPath);

    const opt = env.copyPath ? { copyPath: env.copyPath } : undefined;
    if (withCopy) {
      expect(() => openSqliteRecoveryLog(env.logPath, opt)).toThrow(
        "log-replaced",
      );
      return;
    }
    const log = openSqliteRecoveryLog(env.logPath, opt);
    const coord = openSqliteRecoveryCoordinator(env.logPath, opt);
    try {
      const fence = await coord.readCoordinator(instance.instanceId);
      expect(fence.ok).toBe(true);
      if (!fence.ok) return;
      const opened = await recoverHubStorage(env.config, {
        log,
        coordinator: coord,
        expectedFence: fence.value,
        reason: "reconcile",
        now: () => 2_000,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      try {
        expect(await opened.value.findTopicPerson(p2)).toEqual({
          ok: true,
          value: n2,
        });
        expect(await opened.value.findTopicPerson(p1)).toEqual({
          ok: false,
          code: "payload-digest-mismatch",
        });
        expectDamagedRefusal(
          await opened.value.ensureTopicPerson(p1),
          topicPersonObject(n1),
        );
      } finally {
        await opened.value.stop();
      }
    } finally {
      log[Symbol.dispose]();
      coord[Symbol.dispose]();
    }
  } finally {
    rmSync(env.dir, { recursive: true, force: true });
  }
}

async function runSqliteDamageKind(kind: "bytes" | "json"): Promise<void> {
  const p1 = "front:rec1:40example.com";
  const p2 = "front:rec2:40example.com";
  const env = createSqliteEnv(`jig-tp-rec-${kind}-`, true);
  const paths = [env.logPath, env.copyPath ?? env.logPath];
  const code =
    kind === "bytes" ? "payload-digest-mismatch" : "invalid-anchor-evidence";
  try {
    let rawLog: HostedRecoveryLog | undefined;
    const first = await openSqliteAt(env.config, env.logPath, {
      copyPath: env.copyPath,
      wrap: (log) => {
        rawLog = log;
        return log;
      },
    });
    const n1 = await ensureOne(first.hub, p1);
    const n2 = await ensureOne(first.hub, p2);
    if (!rawLog) throw new HubFixtureError("missing SQLite recovery log");
    const { sqlite, db } = connect(env.config);
    await testWriteTopicRowsSqlite(
      sqlite,
      db,
      rawLog,
      first.hub.fence,
      n1,
      generateTopicSessionId(randomBytes),
    );
    sqlite.close();
    await first.close();

    const obj1 = topicPersonObject(n1);
    let keep: { digest: string; bytes: Uint8Array } | null = null;
    {
      using d = new Database(env.logPath, { readonly: true });
      keep = d
        .query<{ digest: string; bytes: Uint8Array }, [string]>(
          "SELECT digest,bytes FROM recovery_evidence WHERE object_id=?",
        )
        .get(obj1);
    }
    if (!keep) throw new HubFixtureError("missing original evidence row");
    const badBytes =
      kind === "bytes" ? new Uint8Array([0]) : new TextEncoder().encode("{}");
    const badDigest = kind === "bytes" ? keep.digest : digestBytes(badBytes);

    updateSqliteEvidence(paths, obj1, badBytes, badDigest);
    const damaged = await openSqliteAt(env.config, env.logPath, {
      copyPath: env.copyPath,
      now: 2_000,
    });
    const conn1 = connect(env.config);
    try {
      await assertBlockedWhileDamaged(
        damaged.hub,
        conn1.db,
        p1,
        n1,
        p2,
        n2,
        "front:rec3:40example.com",
        code,
      );
    } finally {
      conn1.sqlite.close();
      await damaged.close();
    }

    updateSqliteEvidence(paths, obj1, keep.bytes, keep.digest);
    const repaired = await openSqliteAt(env.config, env.logPath, {
      copyPath: env.copyPath,
      now: 3_000,
    });
    const conn2 = connect(env.config);
    try {
      await assertRepairedState(
        repaired.hub,
        conn2.db,
        p1,
        n1,
        n2,
        "front:rec3:40example.com",
      );
    } finally {
      conn2.sqlite.close();
      await repaired.close();
    }

    updateSqliteEvidence(paths, obj1, badBytes, badDigest);
    const live = await openSqliteAt(env.config, env.logPath, {
      copyPath: env.copyPath,
      now: 4_000,
    });
    try {
      await assertRemovedUnblocksWithoutRestart(
        live.hub,
        n1,
        p1,
        "front:rec4:40example.com",
      );
    } finally {
      await live.close();
    }

    const dupNum = generateTopicPersonId(randomBytes);
    insertSqliteEvidence(paths, makeEvidenceRowBytes(dupNum, p2));
    const doubled = await openSqliteAt(env.config, env.logPath, {
      copyPath: env.copyPath,
      now: 5_000,
    });
    try {
      await assertDoubledClearsWithoutRestart(
        doubled.hub,
        p2,
        n2,
        dupNum,
        "front:rec5:40example.com",
      );
    } finally {
      await doubled.close();
    }
  } finally {
    rmSync(env.dir, { recursive: true, force: true });
  }
}

async function runKeyAndIndexDamageSqlite(): Promise<void> {
  const p1 = "front:key1:40example.com";
  const p2 = "front:key2:40example.com";
  const env = createSqliteEnv("jig-tp-key-lite-", true);
  const paths = [env.logPath, env.copyPath ?? env.logPath];
  try {
    const [n1, n2] = await seedTwoSqlitePeople(env, p1, p2);
    const origObj = topicPersonObject(n1);
    const badKey = `topic-person:${n1.slice(0, -1)}g`;

    const badCases: [string, (d: Database) => void, (d: Database) => void][] = [
      [
        badKey,
        (d) =>
          d.run("UPDATE recovery_evidence SET object_id=? WHERE object_id=?", [
            badKey,
            origObj,
          ]),
        (d) =>
          d.run("UPDATE recovery_evidence SET object_id=? WHERE object_id=?", [
            origObj,
            badKey,
          ]),
      ],
      [
        origObj,
        (d) =>
          d.run("UPDATE recovery_evidence SET revision=2 WHERE object_id=?", [
            origObj,
          ]),
        (d) =>
          d.run("UPDATE recovery_evidence SET revision=1 WHERE object_id=?", [
            origObj,
          ]),
      ],
    ];
    for (const [frag, breakRow, fixRow] of badCases) {
      for (const file of paths) {
        using d = new Database(file, { readwrite: true });
        breakRow(d);
        d.run("PRAGMA wal_checkpoint(TRUNCATE)");
        adoptRehearsalCopy(file);
      }
      const broken = await openSqliteAt(env.config, env.logPath, {
        copyPath: env.copyPath,
        now: 2_000,
      });
      try {
        expect(await broken.hub.findTopicPerson(p2)).toEqual({
          ok: true,
          value: n2,
        });
        expect(await broken.hub.findTopicPerson(p1)).toEqual({
          ok: false,
          code: "invalid-anchor-evidence",
        });
        expectDamagedRefusal(
          await broken.hub.ensureTopicPerson(p1),
          frag,
          false,
        );
      } finally {
        await broken.close();
      }
      for (const file of paths) {
        using d = new Database(file, { readwrite: true });
        fixRow(d);
        d.run("PRAGMA wal_checkpoint(TRUNCATE)");
        adoptRehearsalCopy(file);
      }
      const healed = await openSqliteAt(env.config, env.logPath, {
        copyPath: env.copyPath,
        now: 3_000,
      });
      try {
        expect(await healed.hub.findTopicPerson(p1)).toEqual({
          ok: true,
          value: n1,
        });
      } finally {
        await healed.close();
      }
    }

    // Doubled p2 beside a damaged p1 entry: p2's refusal names ONLY p2's numbers.
    const dupNum = generateTopicPersonId(randomBytes);
    insertSqliteEvidence(paths, makeEvidenceRowBytes(dupNum, p2));
    for (const file of paths) {
      using d = new Database(file, { readwrite: true });
      d.run("UPDATE recovery_evidence SET bytes=? WHERE object_id=?", [
        new Uint8Array([0]),
        origObj,
      ]);
      d.run("PRAGMA wal_checkpoint(TRUNCATE)");
      adoptRehearsalCopy(file);
    }
    const mixed = await openSqliteAt(env.config, env.logPath, {
      copyPath: env.copyPath,
      now: 4_000,
    });
    try {
      await assertDoubledClearsWithoutRestart(
        mixed.hub,
        p2,
        n2,
        dupNum,
        "front:key3:40example.com",
        n1,
      );
    } finally {
      await mixed.close();
    }
  } finally {
    rmSync(env.dir, { recursive: true, force: true });
  }

  // SQLite index corruption on recovery_evidence (no copy): caught once per start.
  const idxEnv = createSqliteEnv("jig-tp-idx-lite-", false);
  try {
    const first = await openSqliteAt(idxEnv.config, idxEnv.logPath);
    const n1 = await ensureOne(first.hub, p1);
    await ensureOne(first.hub, p2);
    await first.close();
    {
      using d = new Database(idxEnv.logPath, { readwrite: true });
      d.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    const raw = readFileSync(idxEnv.logPath);
    const keyBuf = Buffer.from(topicPersonObject(n1));
    const firstAt = raw.indexOf(keyBuf);
    const secondAt = raw.indexOf(keyBuf, firstAt + 1);
    expect(firstAt).toBeGreaterThan(0);
    expect(secondAt).toBeGreaterThan(firstAt);
    raw[secondAt] = (raw[secondAt] ?? 0) ^ 1;
    writeFileSync(idxEnv.logPath, raw);
    adoptRehearsalCopy(idxEnv.logPath);

    const opened = await openSqliteAt(idxEnv.config, idxEnv.logPath, {
      now: 2_000,
    });
    try {
      expect(await opened.hub.findTopicPerson(p1)).toEqual({
        ok: false,
        code: "payload-digest-mismatch",
      });
      expect(await opened.hub.findTopicPerson(p2)).toEqual({
        ok: false,
        code: "payload-digest-mismatch",
      });
      const refused = await opened.hub.ensureTopicPerson(p1);
      expect(refused.ok).toBe(false);
      if (!refused.ok && refused.code === "damaged-joining-entry") {
        expect(refused.reason).toContain("integrity verification");
      }
    } finally {
      await opened.close();
    }
  } finally {
    rmSync(idxEnv.dir, { recursive: true, force: true });
  }
}

export async function runDamagedEntryRecoverySqlite(): Promise<void> {
  for (const kind of ["bytes", "json"] as const) {
    await runSqliteDamageKind(kind);
  }
  await runKeyAndIndexDamageSqlite();
  await runFlippedByteSqlite(false);
  await runFlippedByteSqlite(true);
}

async function runPostgresDamageKind(
  address: string,
  kind: "bytes" | "json",
): Promise<void> {
  const p1 = "front:pgrec1:40example.com";
  const p2 = "front:pgrec2:40example.com";
  const code =
    kind === "bytes" ? "payload-digest-mismatch" : "invalid-anchor-evidence";
  await using env = await postgresHubAndLog(address);
  let n1: string;
  let n2: string;
  let fence: RecoveryFence;
  {
    using hub = await openPgReconcile(env);
    n1 = await ensureOne(hub, p1);
    n2 = await ensureOne(hub, p2);
    fence = hub.fence;
    await hub.stop();
  }
  await writePostgresTopicRowsFor(env, fence, n1);
  const obj1 = topicPersonObject(n1);
  await env.recDb.tamper();
  const [keep] = await env.recDb.owner<
    { digest: string; bytes: Uint8Array }[]
  >`SELECT digest,bytes FROM public.recovery_evidence WHERE object_id=${obj1}`;
  if (!keep) throw new HubFixtureError("missing original PG evidence row");
  const badBytes =
    kind === "bytes" ? new Uint8Array([0]) : new TextEncoder().encode("{}");
  const badDigest = kind === "bytes" ? keep.digest : digestBytes(badBytes);

  await env.recDb
    .owner`UPDATE public.recovery_evidence SET bytes=${badBytes},digest=${badDigest} WHERE object_id=${obj1}`;
  {
    using hub = await openPgReconcile(env);
    using conn = await openPostgresStorage({
      url: env.hubDb.url.href,
      instance,
      timeoutMs: 5_000,
    });
    try {
      await assertBlockedWhileDamaged(
        hub,
        conn.db,
        p1,
        n1,
        p2,
        n2,
        "front:pgrec3:40example.com",
        code,
      );
    } finally {
      await hub.stop();
    }
  }

  await env.recDb
    .owner`UPDATE public.recovery_evidence SET bytes=${keep.bytes},digest=${keep.digest} WHERE object_id=${obj1}`;
  {
    using hub = await openPgReconcile(env);
    using conn = await openPostgresStorage({
      url: env.hubDb.url.href,
      instance,
      timeoutMs: 5_000,
    });
    try {
      await assertRepairedState(
        hub,
        conn.db,
        p1,
        n1,
        n2,
        "front:pgrec3:40example.com",
      );
    } finally {
      await hub.stop();
    }
  }

  await env.recDb
    .owner`UPDATE public.recovery_evidence SET bytes=${badBytes},digest=${badDigest} WHERE object_id=${obj1}`;
  {
    using hub = await openPgReconcile(env);
    try {
      await assertRemovedUnblocksWithoutRestart(
        hub,
        n1,
        p1,
        "front:pgrec4:40example.com",
      );
    } finally {
      await hub.stop();
    }
  }

  const dupNum = generateTopicPersonId(randomBytes);
  const dup = makeEvidenceRowBytes(dupNum, p2);
  await env.recDb
    .owner`INSERT INTO public.recovery_evidence VALUES (${instance.instanceId},${dup.objectId},1,${dup.digest},${dup.bytes})`;
  {
    using hub = await openPgReconcile(env);
    try {
      await assertDoubledClearsWithoutRestart(
        hub,
        p2,
        n2,
        dupNum,
        "front:pgrec5:40example.com",
      );
    } finally {
      await hub.stop();
    }
  }
}

async function runKeyAndMixedDoubledPostgres(address: string): Promise<void> {
  const p1 = "front:pgkey1:40example.com";
  const p2 = "front:pgkey2:40example.com";
  await using env = await postgresHubAndLog(address);
  let n1: string;
  let n2: string;
  {
    using hub = await openPgReconcile(env);
    n1 = await ensureOne(hub, p1);
    n2 = await ensureOne(hub, p2);
    await hub.stop();
  }
  const origObj = topicPersonObject(n1);
  const badKey = `topic-person:${n1.slice(0, -1)}g`;
  await env.recDb.tamper();

  for (const [frag, breakRow, fixRow] of [
    [
      badKey,
      () =>
        env.recDb
          .owner`UPDATE public.recovery_evidence SET object_id=${badKey} WHERE object_id=${origObj}`,
      () =>
        env.recDb
          .owner`UPDATE public.recovery_evidence SET object_id=${origObj} WHERE object_id=${badKey}`,
    ],
    [
      origObj,
      () =>
        env.recDb
          .owner`UPDATE public.recovery_evidence SET revision=2 WHERE object_id=${origObj}`,
      () =>
        env.recDb
          .owner`UPDATE public.recovery_evidence SET revision=1 WHERE object_id=${origObj}`,
    ],
  ] as const) {
    await breakRow();
    {
      using hub = await openPgReconcile(env);
      try {
        expect(await hub.findTopicPerson(p2)).toEqual({ ok: true, value: n2 });
        expect(await hub.findTopicPerson(p1)).toEqual({
          ok: false,
          code: "invalid-anchor-evidence",
        });
        expectDamagedRefusal(await hub.ensureTopicPerson(p1), frag, false);
      } finally {
        await hub.stop();
      }
    }
    await fixRow();
    {
      using hub = await openPgReconcile(env);
      try {
        expect(await hub.findTopicPerson(p1)).toEqual({ ok: true, value: n1 });
      } finally {
        await hub.stop();
      }
    }
  }

  // Doubled p2 beside a damaged p1 entry: p2's refusal names ONLY p2's numbers.
  const dupNum = generateTopicPersonId(randomBytes);
  const dup = makeEvidenceRowBytes(dupNum, p2);
  await env.recDb
    .owner`INSERT INTO public.recovery_evidence VALUES (${instance.instanceId},${dup.objectId},1,${dup.digest},${dup.bytes})`;
  await env.recDb
    .owner`UPDATE public.recovery_evidence SET bytes=${new Uint8Array([0])} WHERE object_id=${origObj}`;
  {
    using hub = await openPgReconcile(env);
    try {
      await assertDoubledClearsWithoutRestart(
        hub,
        p2,
        n2,
        dupNum,
        "front:pgkey3:40example.com",
        n1,
      );
    } finally {
      await hub.stop();
    }
  }
}

export async function runDamagedEntryRecoveryPostgres(
  address: string,
): Promise<void> {
  // Two at a time: each holds a log and a coordinator, 20 sessions together,
  // and the test server has 100 for the files that run beside this one too.
  const bytesThenJson = async () => {
    await runPostgresDamageKind(address, "bytes");
    await runPostgresDamageKind(address, "json");
  };
  await Promise.all([bytesThenJson(), runKeyAndMixedDoubledPostgres(address)]);
}
