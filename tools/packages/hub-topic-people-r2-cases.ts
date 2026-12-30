// Round-2 test cases for #5702 (part 1): all 12 topicViewerReads absent===hidden,
// missing-entry non-reuse (restore & without restore), CSPRNG randomness,
// doubled-entry refusal, and 16-case strict schema audit.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SQL as DrizzleSQL, sql } from "drizzle-orm/sql";
import { byCodeUnit } from "../../packages/hub/src/core/source-bindings/checkpoint.ts";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryFence,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  adoptRehearsalCopy,
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import {
  connect,
  type ListenerStorageConfig,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { openPostgresStorage } from "../../packages/hub/src/storage/postgres/connection.ts";
import { recoverPostgresStorage } from "../../packages/hub/src/storage/postgres/recovery-store.ts";
import { postgresRecoveryRows } from "../../packages/hub/src/storage/postgres/row-changes.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/recovered.ts";
import { recoveryRows } from "../../packages/hub/src/storage/row-changes.ts";
import {
  generateTopicPersonId,
  generateTopicSessionId,
  topicPersonObject,
} from "../../packages/hub/src/storage/topic-person-schema.ts";
import {
  topicReadOperations,
  topicViewerReads,
} from "../../packages/hub/src/storage/topics-reads.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import {
  initial,
  recoveryFixture,
} from "../design/hub-storage-recovery-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import {
  ALICE_PRINCIPAL,
  assertValidTopicPersonNumber,
  BOB_PRINCIPAL,
  OIDC_PRINCIPAL,
  openSqliteHub,
  postgresHubAndLog,
  riggedRandom,
  testWriteTopicRowsPostgres,
  testWriteTopicRowsSqlite,
  topicPersonWriteStatements,
} from "./hub-topic-people-fixture.ts";

const ALL_TOPIC_VIEWER_READERS = [
  "answerEffects",
  "answerEvidence",
  "answerableTopicAsk",
  "canOpenShelfVersion",
  "countTopicAsks",
  "countWaitingTopicAsks",
  "openAsksForSubject",
  "topicAskByNumber",
  "topicPageAsks",
  "topicPageTimeline",
  "topicShelfItems",
  "waitingTopicAsks",
] as const;

export interface SqliteTestEnv {
  readonly dir: string;
  readonly databasePath: string;
  readonly logPath: string;
  readonly copyPath?: string | undefined;
  readonly config: ListenerStorageConfig;
}

export function createSqliteEnv(
  prefix: string,
  withCopy = false,
): SqliteTestEnv {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const databasePath = join(dir, "hub.sqlite");
  const logPath = join(dir, "log.sqlite");
  const config: ListenerStorageConfig = { databasePath, instance };
  provision(config);
  const { sqlite } = connect(config);
  sqlite.run("UPDATE instance_root SET quarantine_until=1");
  sqlite.close();
  createSqliteRecoveryLog(logPath, instance.instanceId, ["directory", "work"]);
  if (withCopy) {
    const copyPath = join(dir, "copy.sqlite");
    createSqliteRecoveryCopy(logPath, copyPath);
    return { dir, databasePath, logPath, copyPath, config };
  }
  return { dir, databasePath, logPath, config };
}

export async function ensureOne(
  hub: RecoveredHubStorage,
  principalId: string,
): Promise<string> {
  const res = await hub.ensureTopicPerson(principalId);
  expect(res.ok).toBe(true);
  if (!res.ok) throw new HubFixtureError(res.code);
  assertValidTopicPersonNumber(res.personNumber);
  return res.personNumber;
}

export async function openSqliteAt(
  config: ListenerStorageConfig,
  logPath: string,
  options: {
    readonly copyPath?: string | undefined;
    readonly reason?: "reconcile" | "restore";
    readonly now?: number;
    readonly wrap?: (log: HostedRecoveryLog) => HostedRecoveryLog;
  } = {},
) {
  const rawLog = openSqliteRecoveryLog(
    logPath,
    options.copyPath ? { copyPath: options.copyPath } : undefined,
  );
  const coord = openSqliteRecoveryCoordinator(
    logPath,
    options.copyPath ? { copyPath: options.copyPath } : undefined,
  );
  const cur = await coord.readCoordinator(instance.instanceId);
  expect(cur.ok).toBe(true);
  if (!cur.ok) {
    rawLog[Symbol.dispose]();
    coord[Symbol.dispose]();
    throw new HubFixtureError(cur.code);
  }
  const opened = await recoverHubStorage(config, {
    log: options.wrap ? options.wrap(rawLog) : rawLog,
    coordinator: coord,
    expectedFence: cur.value,
    reason: options.reason ?? "reconcile",
    now: () => options.now ?? 1_000,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) {
    rawLog[Symbol.dispose]();
    coord[Symbol.dispose]();
    throw new HubFixtureError(opened.code);
  }
  return {
    hub: opened.value,
    close: async () => {
      await opened.value.stop();
      rawLog[Symbol.dispose]();
      coord[Symbol.dispose]();
    },
  };
}

export async function openPgWithLog(
  env: Awaited<ReturnType<typeof postgresHubAndLog>>,
  log: HostedRecoveryLog,
  now = 2_000,
): Promise<RecoveredHubStorage> {
  const cur = await env.coordinator.readCoordinator(instance.instanceId);
  expect(cur.ok).toBe(true);
  if (!cur.ok) throw new HubFixtureError(cur.code);
  const opened = await recoverPostgresStorage(
    { url: env.hubDb.url.href, instance, timeoutMs: 5_000 },
    {
      log,
      coordinator: env.coordinator,
      expectedFence: cur.value,
      reason: "reconcile",
      now: () => now,
    },
  );
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new HubFixtureError(opened.code);
  return opened.value;
}

export async function openPgReconcile(
  env: Awaited<ReturnType<typeof postgresHubAndLog>>,
) {
  const cur = await env.coordinator.readCoordinator(instance.instanceId);
  if (!cur.ok) {
    throw new HubFixtureError(`coordinator read failed: ${cur.code}`);
  }
  return env.open("reconcile", cur.value);
}

export function makeEvidenceRowBytes(
  personNumber: string,
  principalId: string,
) {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      personNumber,
      principalId,
      salt: "0".repeat(32),
      v: 1,
    }),
  );
  return {
    objectId: topicPersonObject(personNumber),
    digest: digestBytes(bytes),
    bytes,
  };
}

export function deleteSqliteEvidenceRow(
  logPath: string,
  personNumber: string,
): void {
  using db = new Database(logPath, { readwrite: true });
  db.run("DELETE FROM recovery_evidence WHERE object_id=?", [
    topicPersonObject(personNumber),
  ]);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
}

async function appendLoggedWorkRow(
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  prefix: string,
  payload: Uint8Array,
): Promise<void> {
  const [head] = db.all<{
    applied_seq: number | bigint;
    entry_digest: string | null;
  }>(sql`SELECT applied_seq,entry_digest FROM partition_head WHERE p='work'`);
  const [pos] = db.all<{ serial: number | bigint; op_id: string | null }>(
    sql`SELECT serial,op_id FROM recovery_position WHERE singleton=1`,
  );
  const serial = Number(pos?.serial ?? 0) + 1;
  const opId = `${prefix}-${serial}`;
  const app = await log.append({
    ...fence,
    partition: "work",
    expectedPrevSeq: Number(head?.applied_seq ?? 0),
    expectedPrevDigest: head?.entry_digest ?? "",
    version: 1,
    opId,
    retryKey: null,
    payload,
    payloadDigest: digestBytes(payload),
    decidedTransition: JSON.stringify({
      kind: "sqlite-redo-v1",
      opId: pos?.op_id ?? null,
      serial,
    }),
  });
  expect(app.ok).toBe(true);
  if (!app.ok) throw new HubFixtureError(app.code);
  db.run(
    sql`UPDATE partition_head SET applied_seq=${app.value.seq},op_id=${opId},entry_digest=${app.value.digest} WHERE p='work'`,
  );
  db.run(
    sql`UPDATE recovery_position SET serial=${serial},op_id=${opId} WHERE singleton=1`,
  );
}

async function writeMemberLeaveSqlite(
  env: SqliteTestEnv,
  fence: RecoveryFence,
  ownerNum: string,
  victimNum: string,
): Promise<void> {
  using log = openSqliteRecoveryLog(
    env.logPath,
    env.copyPath ? { copyPath: env.copyPath } : undefined,
  );
  {
    const { sqlite, db } = connect(env.config);
    try {
      await testWriteTopicRowsSqlite(
        sqlite,
        db,
        log,
        fence,
        ownerNum,
        generateTopicSessionId(randomBytes),
      );
    } finally {
      sqlite.close();
    }
  }
  const { sqlite, db } = connect(env.config);
  try {
    const cap = recoveryRows(sqlite).capture();
    for (const stmt of [
      sql`INSERT INTO topic_member VALUES ('work',${victimNum},'t-1','member')`,
      sql`DELETE FROM topic_member WHERE p='work' AND principal=${victimNum} AND topic_id='t-1'`,
    ]) {
      sqlite.run("BEGIN IMMEDIATE");
      const take = cap("work");
      db.run(stmt);
      await appendLoggedWorkRow(db, log, fence, "leave", take());
      sqlite.run("COMMIT");
    }
  } finally {
    sqlite.close();
  }
}

async function writeMemberLeavePostgres(
  env: Awaited<ReturnType<typeof postgresHubAndLog>>,
  fence: RecoveryFence,
  ownerNum: string,
  victimNum: string,
): Promise<void> {
  using conn = await openPostgresStorage({
    url: env.hubDb.url.href,
    instance,
    timeoutMs: 5_000,
  });
  await testWriteTopicRowsPostgres(
    conn.db,
    env.log,
    fence,
    ownerNum,
    generateTopicSessionId(randomBytes),
  );
  const stmts: readonly DrizzleSQL[] = [
    sql`INSERT INTO topic_member VALUES ('work',${victimNum},'t-1','member')`,
    sql`DELETE FROM topic_member WHERE p='work' AND principal=${victimNum} AND topic_id='t-1'`,
  ];
  for (const stmt of stmts) {
    const codec = postgresRecoveryRows(conn.db);
    conn.db.run(sql`BEGIN`);
    const take = codec.capture("work");
    conn.db.run(stmt);
    await appendLoggedWorkRow(conn.db, env.log, fence, "pg-leave", take());
    conn.db.run(sql`COMMIT`);
  }
}

// ── 12-reader absent === hidden === missing ─────────────────────────────────

function extraReaderStatements(ownerNum: string) {
  return [
    sql`INSERT INTO event_record VALUES ('work','topic-event','t-1',1,'ask',1000,'{"v":1}')`,
    sql`INSERT INTO shelf_item VALUES ('work','sh-2',${ownerNum},'sha256:nd2',NULL,1)`,
    sql`INSERT INTO shelf_version VALUES ('work','sh-2',1,'page','sha256:m2',NULL,64,'sha256:tx2',NULL,${ownerNum},0,1001,NULL,NULL,NULL,NULL)`,
    sql`INSERT INTO topic_shelf VALUES ('work','t-1','sh-2',1,0,1001)`,
    sql`INSERT INTO subject_link VALUES ('work','t-1','a-open','repo:r1','pr:1','about','merged')`,
    sql`INSERT INTO ask VALUES ('work','a-peer','t-1','decision',3,1,'sha256:cd3','open','ordinary',NULL,'batch-1','phone',${ownerNum},0,1,0,1020,NULL,NULL,NULL)`,
    sql`INSERT INTO ask_link VALUES ('work','t-1','a-1','affects','a-open','opt-a',0)`,
    sql`INSERT INTO ask_link VALUES ('work','t-1','a-1','blocks','a-peer','',0)`,
    sql`INSERT INTO citation VALUES ('work','a-1',1,'sh-2',1,'opt-a')`,
  ];
}

function unwrapOk<T>(
  res:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly code: string },
): T {
  if (!res.ok) throw new HubFixtureError(`expected ok result, got ${res.code}`);
  return res.value;
}

async function assertOwnerReadsVisible(
  reads: ReturnType<typeof topicViewerReads>,
): Promise<void> {
  expect(
    unwrapOk(await reads.waitingTopicAsks(ALICE_PRINCIPAL)).length,
  ).toBeGreaterThan(0);
  expect(
    unwrapOk(await reads.countWaitingTopicAsks(ALICE_PRINCIPAL)),
  ).toBeGreaterThan(0);
  expect(
    unwrapOk(
      await reads.answerableTopicAsk({
        actor: ALICE_PRINCIPAL,
        askId: "a-open",
        revision: 1,
        contentDigest: "sha256:cd2",
        answerSeen: 0,
      }),
    ),
  ).toBe("a-open");
  expect(
    unwrapOk(await reads.topicPageAsks(ALICE_PRINCIPAL, "t-1")).length,
  ).toBeGreaterThan(0);
  expect(
    unwrapOk(await reads.countTopicAsks(ALICE_PRINCIPAL, "t-1")),
  ).toBeGreaterThan(0);
  expect(
    unwrapOk(await reads.topicPageTimeline(ALICE_PRINCIPAL, "t-1", 0)).length,
  ).toBeGreaterThan(0);
  const shelf = unwrapOk(
    await reads.topicShelfItems(ALICE_PRINCIPAL, "t-1", 1),
  );
  expect(shelf.items).toHaveLength(1);
  expect(shelf.more).toBe(true);
  const subj = unwrapOk(
    await reads.openAsksForSubject(ALICE_PRINCIPAL, "repo:r1", "pr:1"),
  );
  expect(subj.items).toHaveLength(1);
  expect(subj.more).toBe(false);
  const effects = unwrapOk(
    await reads.answerEffects(ALICE_PRINCIPAL, "a-1", "opt-a", 1),
  );
  expect(effects.items).toHaveLength(1);
  expect(effects.more).toBe(true);
  expect(
    unwrapOk(
      await reads.topicAskByNumber(ALICE_PRINCIPAL, "t-1", "decision", 1),
    )?.askId,
  ).toBe("a-1");
  const ev = unwrapOk(await reads.answerEvidence(ALICE_PRINCIPAL, "a-1", 1, 1));
  expect(ev.items).toHaveLength(1);
  expect(ev.more).toBe(true);
  expect(
    unwrapOk(await reads.canOpenShelfVersion(ALICE_PRINCIPAL, "sh-1", 1))
      ?.shelfId,
  ).toBe("sh-1");
}

async function assertAllTwelveTopicViewerReaders(
  db: Queries,
  ownerNum: string,
): Promise<void> {
  const outsiderNum = generateTopicPersonId(randomBytes);
  const low = topicReadOperations(db);
  expect(() => low.waitingTopicAsks(ALICE_PRINCIPAL)).toThrow();
  const map = new Map<string, string>([
    [ALICE_PRINCIPAL, ownerNum],
    [BOB_PRINCIPAL, outsiderNum],
  ]);
  const reads = topicViewerReads(db, async (p) => ({
    ok: true,
    value: map.get(p),
  }));
  expect(Object.keys(reads).sort(byCodeUnit)).toEqual([
    ...ALL_TOPIC_VIEWER_READERS,
  ]);
  expect(Object.keys(low).sort(byCodeUnit)).toEqual([
    ...ALL_TOPIC_VIEWER_READERS,
  ]);
  await assertOwnerReadsVisible(reads);

  const emptyBounded = { ok: true, value: { items: [], more: false } };
  const askQuery = (actor: string, askId: string) => ({
    actor,
    askId,
    revision: 1,
    contentDigest: "sha256:cd2",
    answerSeen: 0,
  });
  const cases: readonly (readonly [
    (typeof ALL_TOPIC_VIEWER_READERS)[number],
    Promise<unknown>,
    Promise<unknown>,
    Promise<unknown> | undefined,
    unknown,
  ])[] = [
    [
      "waitingTopicAsks",
      reads.waitingTopicAsks(BOB_PRINCIPAL),
      reads.waitingTopicAsks(OIDC_PRINCIPAL),
      undefined,
      { ok: true, value: [] },
    ],
    [
      "countWaitingTopicAsks",
      reads.countWaitingTopicAsks(BOB_PRINCIPAL),
      reads.countWaitingTopicAsks(OIDC_PRINCIPAL),
      undefined,
      { ok: true, value: 0 },
    ],
    [
      "answerableTopicAsk",
      reads.answerableTopicAsk(askQuery(BOB_PRINCIPAL, "a-open")),
      reads.answerableTopicAsk(askQuery(OIDC_PRINCIPAL, "a-open")),
      reads.answerableTopicAsk(askQuery(ALICE_PRINCIPAL, "a-missing")),
      { ok: true, value: undefined },
    ],
    [
      "topicPageAsks",
      reads.topicPageAsks(BOB_PRINCIPAL, "t-1"),
      reads.topicPageAsks(OIDC_PRINCIPAL, "t-1"),
      reads.topicPageAsks(ALICE_PRINCIPAL, "t-missing"),
      { ok: true, value: [] },
    ],
    [
      "countTopicAsks",
      reads.countTopicAsks(BOB_PRINCIPAL, "t-1"),
      reads.countTopicAsks(OIDC_PRINCIPAL, "t-1"),
      reads.countTopicAsks(ALICE_PRINCIPAL, "t-missing"),
      { ok: true, value: 0 },
    ],
    [
      "topicPageTimeline",
      reads.topicPageTimeline(BOB_PRINCIPAL, "t-1", 0),
      reads.topicPageTimeline(OIDC_PRINCIPAL, "t-1", 0),
      reads.topicPageTimeline(ALICE_PRINCIPAL, "t-missing", 0),
      { ok: true, value: [] },
    ],
    [
      "topicShelfItems",
      reads.topicShelfItems(BOB_PRINCIPAL, "t-1"),
      reads.topicShelfItems(OIDC_PRINCIPAL, "t-1"),
      reads.topicShelfItems(ALICE_PRINCIPAL, "t-missing"),
      emptyBounded,
    ],
    [
      "openAsksForSubject",
      reads.openAsksForSubject(BOB_PRINCIPAL, "repo:r1", "pr:1"),
      reads.openAsksForSubject(OIDC_PRINCIPAL, "repo:r1", "pr:1"),
      reads.openAsksForSubject(ALICE_PRINCIPAL, "repo:r1", "pr:missing"),
      emptyBounded,
    ],
    [
      "answerEffects",
      reads.answerEffects(BOB_PRINCIPAL, "a-1", "opt-a"),
      reads.answerEffects(OIDC_PRINCIPAL, "a-1", "opt-a"),
      reads.answerEffects(ALICE_PRINCIPAL, "a-missing", "opt-a"),
      emptyBounded,
    ],
    [
      "topicAskByNumber",
      reads.topicAskByNumber(BOB_PRINCIPAL, "t-1", "decision", 1),
      reads.topicAskByNumber(OIDC_PRINCIPAL, "t-1", "decision", 1),
      reads.topicAskByNumber(ALICE_PRINCIPAL, "t-missing", "decision", 1),
      { ok: true, value: undefined },
    ],
    [
      "answerEvidence",
      reads.answerEvidence(BOB_PRINCIPAL, "a-1", 1),
      reads.answerEvidence(OIDC_PRINCIPAL, "a-1", 1),
      reads.answerEvidence(ALICE_PRINCIPAL, "a-missing", 1),
      emptyBounded,
    ],
    [
      "canOpenShelfVersion",
      reads.canOpenShelfVersion(BOB_PRINCIPAL, "sh-1", 1),
      reads.canOpenShelfVersion(OIDC_PRINCIPAL, "sh-1", 1),
      reads.canOpenShelfVersion(ALICE_PRINCIPAL, "sh-missing", 1),
      { ok: true, value: undefined },
    ],
  ];
  expect(cases.map(([name]) => name).sort(byCodeUnit)).toEqual([
    ...ALL_TOPIC_VIEWER_READERS,
  ]);
  for (const [name, hiddenP, absentP, missingP, expected] of cases) {
    const hidden = await hiddenP;
    expect(hidden, `${name} hidden`).toEqual(expected);
    expect(await absentP, `${name} absent === hidden`).toEqual(hidden);
    if (missingP) {
      expect(await missingP, `${name} missing === hidden`).toEqual(hidden);
    }
  }
}

export async function runTopicViewerReadersSqlite(): Promise<void> {
  using f = recoveryFixture();
  const ownerNum = generateTopicPersonId(randomBytes);
  const { sqlite, db } = connect(f.config);
  try {
    for (const stmt of [
      ...topicPersonWriteStatements(ownerNum),
      ...extraReaderStatements(ownerNum),
    ]) {
      db.run(stmt);
    }
    const details = sqlite
      .query<{ detail: string }, [string, string]>(
        `EXPLAIN QUERY PLAN SELECT a.ask_id FROM ask a
         JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state='active'
         JOIN topic_member m ON m.p=a.p AND m.principal=? AND m.topic_id=a.topic_id
         WHERE a.p='work' AND a.assignee=? AND a.closed_ms IS NULL
         ORDER BY a.stopped DESC,a.due_ms NULLS LAST,a.asked_ms,a.ask_id LIMIT 50`,
      )
      .all(ownerNum, ownerNum)
      .map((r) => r.detail);
    expect(details.some((d) => /\bSCAN\b/.test(d))).toBe(false);
    await assertAllTwelveTopicViewerReaders(db, ownerNum);
  } finally {
    sqlite.close();
  }
}

export async function runTopicViewerReadersPostgres(
  address: string,
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  const ownerNum = generateTopicPersonId(randomBytes);
  using conn = await openPostgresStorage({
    url: env.hubDb.url.href,
    instance,
    timeoutMs: 5_000,
  });
  for (const stmt of [
    ...topicPersonWriteStatements(ownerNum),
    ...extraReaderStatements(ownerNum),
  ]) {
    conn.db.run(stmt);
  }
  await assertAllTwelveTopicViewerReaders(conn.db, ownerNum);
}

// ── Point 1: a missing entry frees no number ────────────────────────────────

async function assertVictimNotReused(
  hub: RecoveredHubStorage,
  ownerNum: string,
  victimNum: string,
  label: string,
): Promise<void> {
  expect(await hub.findTopicPerson(BOB_PRINCIPAL)).toEqual({
    ok: true,
    value: undefined,
  });
  expect(await hub.findTopicPrincipal(victimNum)).toEqual({
    ok: true,
    value: undefined,
  });
  expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
    ok: true,
    value: ownerNum,
  });
  for (let i = 0; i < 80; i += 1) {
    const got = await ensureOne(hub, `front:${label}-${i}:40example.com`);
    expect(got, `${label}: reused ${victimNum} for ${i}`).not.toBe(victimNum);
  }
}

async function runOneNoReuseSqlite(
  mode: "restore" | "reconcile-without-restore",
  kind: "member-left" | "bound-only",
): Promise<void> {
  const env = createSqliteEnv(`jig-tp-noreuse-${mode}-${kind}-`, true);
  try {
    const first = await openSqliteAt(env.config, env.logPath, {
      copyPath: env.copyPath,
    });
    const ownerNum = await ensureOne(first.hub, ALICE_PRINCIPAL);
    const victimNum = await ensureOne(first.hub, BOB_PRINCIPAL);
    const fence = first.hub.fence;
    await first.close();

    if (kind === "member-left") {
      await writeMemberLeaveSqlite(env, fence, ownerNum, victimNum);
    }
    {
      using d = new Database(env.logPath);
      d.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    const targetLog =
      mode === "restore" ? join(env.dir, "lost.sqlite") : env.logPath;
    if (mode === "restore") {
      copyFileSync(env.logPath, targetLog);
      deleteSqliteEvidenceRow(targetLog, victimNum);
      adoptRehearsalCopy(targetLog);
    } else {
      deleteSqliteEvidenceRow(env.logPath, victimNum);
      if (env.copyPath) deleteSqliteEvidenceRow(env.copyPath, victimNum);
      adoptRehearsalCopy(env.logPath);
      if (env.copyPath) adoptRehearsalCopy(env.copyPath);
    }
    const targetDb =
      mode === "restore" ? join(env.dir, "restored.sqlite") : env.databasePath;
    if (mode === "restore") {
      provision({ databasePath: targetDb, instance });
      const { sqlite } = connect({ databasePath: targetDb, instance });
      sqlite.run("UPDATE instance_root SET quarantine_until=1");
      sqlite.close();
    }
    const second = await openSqliteAt(
      { databasePath: targetDb, instance },
      targetLog,
      {
        copyPath: mode === "restore" ? undefined : env.copyPath,
        reason: mode === "restore" ? "restore" : "reconcile",
        now: 2_000,
      },
    );
    try {
      await assertVictimNotReused(
        second.hub,
        ownerNum,
        victimNum,
        `lite-${mode}-${kind}`,
      );
    } finally {
      await second.close();
    }
  } finally {
    rmSync(env.dir, { recursive: true, force: true });
  }
}

export async function runNoReuseOnMissingEvidenceSqlite(): Promise<void> {
  for (const mode of ["restore", "reconcile-without-restore"] as const) {
    for (const kind of ["member-left", "bound-only"] as const) {
      await runOneNoReuseSqlite(mode, kind);
    }
  }
}

async function runOneNoReusePostgres(
  address: string,
  mode: "restore" | "reconcile-without-restore",
  kind: "member-left" | "bound-only",
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  let ownerNum: string;
  let victimNum: string;
  let fence: RecoveryFence;
  {
    using hub = await openPgReconcile(env);
    ownerNum = await ensureOne(hub, ALICE_PRINCIPAL);
    victimNum = await ensureOne(hub, BOB_PRINCIPAL);
    fence = hub.fence;
    await hub.stop();
  }
  if (kind === "member-left") {
    await writeMemberLeavePostgres(env, fence, ownerNum, victimNum);
  }
  await env.recDb.tamper();
  await env.recDb
    .owner`DELETE FROM public.recovery_evidence WHERE object_id=${topicPersonObject(victimNum)}`;
  const cur = await env.coordinator.readCoordinator(instance.instanceId);
  expect(cur.ok).toBe(true);
  if (!cur.ok) return;
  const freshDb = mode === "restore" ? await env.cloneEmptyHubDb() : undefined;
  try {
    using hub = await env.open(
      mode === "restore" ? "restore" : "reconcile",
      cur.value,
      undefined,
      freshDb ? freshDb.url.href : env.hubDb.url.href,
    );
    await assertVictimNotReused(hub, ownerNum, victimNum, `pg-${mode}-${kind}`);
    await hub.stop();
  } finally {
    await freshDb?.[Symbol.asyncDispose]();
  }
}

export async function runNoReuseOnMissingEvidencePostgres(
  address: string,
): Promise<void> {
  for (const mode of ["restore", "reconcile-without-restore"] as const) {
    await Promise.all([
      runOneNoReusePostgres(address, mode, "member-left"),
      runOneNoReusePostgres(address, mode, "bound-only"),
    ]);
  }
}

// ── Point 2: CSPRNG randomness & doubled joining entry ──────────────────────

function assertRandomDistribution(numbers: readonly string[]): void {
  expect(numbers).toHaveLength(32);
  expect(new Set(numbers).size).toBe(32);
  const asc = [...numbers].sort(byCodeUnit);
  expect(numbers).not.toEqual(asc);
  expect(numbers).not.toEqual([...asc].reverse());
  const firstBytes = new Set(numbers.map((n) => n.slice(7, 9)));
  const lastBytes = new Set(numbers.map((n) => n.slice(-2)));
  expect(firstBytes.size).toBeGreaterThanOrEqual(8);
  expect(lastBytes.size).toBeGreaterThanOrEqual(8);
}

export async function runRandomnessGuardSqlite(): Promise<void> {
  using f = recoveryFixture();
  using hub = await openSqliteHub(f);
  const assigned: string[] = [];
  for (let i = 0; i < 32; i += 1) {
    assigned.push(await ensureOne(hub, `front:rand-sqlite-${i}:40example.com`));
  }
  assertRandomDistribution(assigned);
  await hub.stop();

  using f2 = recoveryFixture();
  const exactBytes = Buffer.from("00ff10ef20df30cf40bf50af609f708f", "hex");
  using hub2 = await openSqliteHub(
    f2,
    "reconcile",
    initial,
    riggedRandom([exactBytes, randomBytes(16)]),
  );
  expect(await ensureOne(hub2, ALICE_PRINCIPAL)).toBe(
    `person:${exactBytes.toString("hex")}`,
  );
  await hub2.stop();
}

export async function runRandomnessGuardPostgres(
  address: string,
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  using hub = await openPgReconcile(env);
  const assigned: string[] = [];
  for (let i = 0; i < 32; i += 1) {
    assigned.push(await ensureOne(hub, `front:rand-pg-${i}:40example.com`));
  }
  assertRandomDistribution(assigned);
  await hub.stop();
}

async function assertDoubledRefused(
  hub: RecoveredHubStorage,
  aliceNum: string,
  dupNum: string,
): Promise<void> {
  expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
    ok: false,
    code: "invalid-anchor-evidence",
  });
  expect(await hub.findTopicPrincipal(aliceNum)).toEqual({
    ok: false,
    code: "invalid-anchor-evidence",
  });
  expect(await hub.findTopicPrincipal(dupNum)).toEqual({
    ok: false,
    code: "invalid-anchor-evidence",
  });
  expect((await hub.ensureTopicPerson(ALICE_PRINCIPAL)).ok).toBe(false);
}

export async function runDoubledEntryRefusedSqlite(): Promise<void> {
  const env = createSqliteEnv("jig-tp-doubled-sqlite-");
  try {
    const first = await openSqliteAt(env.config, env.logPath);
    const aliceNum = await ensureOne(first.hub, ALICE_PRINCIPAL);
    await ensureOne(first.hub, BOB_PRINCIPAL);
    await first.close();

    const dupNum = generateTopicPersonId(randomBytes);
    const dup = makeEvidenceRowBytes(dupNum, ALICE_PRINCIPAL);
    {
      using d = new Database(env.logPath, { readwrite: true });
      d.run("INSERT INTO recovery_evidence VALUES (?,?,1,?,?)", [
        instance.instanceId,
        dup.objectId,
        dup.digest,
        dup.bytes,
      ]);
      d.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    adoptRehearsalCopy(env.logPath);
    const second = await openSqliteAt(env.config, env.logPath, { now: 2_000 });
    try {
      await assertDoubledRefused(second.hub, aliceNum, dupNum);
    } finally {
      await second.close();
    }
  } finally {
    rmSync(env.dir, { recursive: true, force: true });
  }
}

export async function runDoubledEntryRefusedPostgres(
  address: string,
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  let aliceNum: string;
  {
    using hub = await openPgReconcile(env);
    aliceNum = await ensureOne(hub, ALICE_PRINCIPAL);
    await ensureOne(hub, BOB_PRINCIPAL);
    await hub.stop();
  }
  const dupNum = generateTopicPersonId(randomBytes);
  const dup = makeEvidenceRowBytes(dupNum, ALICE_PRINCIPAL);
  await env.recDb.tamper();
  await env.recDb
    .owner`INSERT INTO public.recovery_evidence VALUES (${instance.instanceId},${dup.objectId},1,${dup.digest},${dup.bytes})`;
  using hub = await openPgReconcile(env);
  await assertDoubledRefused(hub, aliceNum, dupNum);
  await hub.stop();
}
