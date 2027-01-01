// Shared test-only writer, log-entry scanner, and SQLite/PostgreSQL fixtures
// for #5702 (random topic person numbers kept outside the permanent log).
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm/sql";
import type { SQL } from "bun";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryFence,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import { recoverPostgresStorage } from "../../packages/hub/src/storage/postgres/recovery-store.ts";
import {
  postgresRecoveryRows,
  RECORDING,
} from "../../packages/hub/src/storage/postgres/row-changes.ts";
import { recoveryRows } from "../../packages/hub/src/storage/row-changes.ts";
import {
  generateTopicSessionId,
  isTopicPersonId,
} from "../../packages/hub/src/storage/topic-person-schema.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import {
  initial,
  type recoveryFixture,
} from "../design/hub-storage-recovery-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { disposableDatabase } from "./postgres-test-database.ts";
import { recoveryDatabase } from "./recovery-log/postgres-fixture.ts";

export const ALICE_EMAIL = "alice.secret@example.com";
export const ALICE_PRINCIPAL = "front:alice.secret:40example.com";
export const BOB_EMAIL = "bob.secret@example.com";
export const BOB_PRINCIPAL = "front:bob.secret:40example.com";
export const OIDC_SUB = "okta-user-99182736";
export const OIDC_PRINCIPAL = `oidc:${"b".repeat(64)}`;
export const GITHUB_LOGIN = "octo-alice-99";
export const GITHUB_PRINCIPAL = `github:${GITHUB_LOGIN}`;

export const PERSON_IDENTIFIERS = [
  ALICE_EMAIL,
  "alice.secret",
  ALICE_PRINCIPAL,
  BOB_EMAIL,
  "bob.secret",
  BOB_PRINCIPAL,
  OIDC_SUB,
  OIDC_PRINCIPAL,
  GITHUB_LOGIN,
  GITHUB_PRINCIPAL,
];

/** Write rows into EVERY Step 14 table that names a person (and its parents)
 * using the supplied random person number and random session ID, returning the
 * SQL statements so callers can execute them inside a captured transaction. */
export function topicPersonWriteStatements(
  personNumber: string,
  sessionId = generateTopicSessionId(randomBytes),
) {
  return [
    sql`INSERT INTO topics_used VALUES (1,1000)`,
    sql`INSERT INTO topic VALUES ('work','t-1','active','off',1,1,1,0,1,'sha256:td1',1000,NULL)`,
    sql`INSERT INTO topic_member VALUES ('work',${personNumber},'t-1','owner')`,
    sql`INSERT INTO topic_lead VALUES ('work','t-1',1,${personNumber},${sessionId},'sha256:kd1',0,1000,NULL,NULL)`,
    sql`INSERT INTO ask VALUES ('work','a-1','t-1','decision',1,1,'sha256:cd1','answered','ordinary','opt-a','batch-1','phone',${personNumber},0,1,1,1000,2000,NULL,1100)`,
    sql`INSERT INTO ask VALUES ('work','a-open','t-1','decision',2,1,'sha256:cd2','open','ordinary',NULL,'batch-1','phone',${personNumber},1,1,0,1010,2100,NULL,NULL)`,
    sql`INSERT INTO ask_revision VALUES ('work','a-1',1,'sha256:cd1','obj-1',1000)`,
    sql`INSERT INTO ask_revision VALUES ('work','a-open',1,'sha256:cd2','obj-2',1010)`,
    sql`INSERT INTO ask_answer VALUES ('work','a-1',1,1,'sha256:cd1','opt-a',${personNumber},${sessionId},'reported','sha256:ans1',1100,NULL,NULL)`,
    sql`INSERT INTO shelf_item VALUES ('work','sh-1',${personNumber},'sha256:nd1',NULL,1)`,
    sql`INSERT INTO shelf_version VALUES ('work','sh-1',1,'page','sha256:m1',NULL,128,'sha256:tx1',${sessionId},${personNumber},0,1000,${personNumber},NULL,NULL,NULL)`,
    sql`INSERT INTO topic_shelf VALUES ('work','t-1','sh-1',1,1,1000)`,
    sql`INSERT INTO citation VALUES ('work','a-1',1,'sh-1',1,'opt-a')`,
    sql`INSERT INTO entry_comment VALUES ('work','cm-1','t-1','a-1',1,${personNumber},${sessionId},0,1,'sha256:c1',1050,NULL)`,
  ];
}

async function appendWorkPayload(
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  head:
    | { applied_seq: number | bigint; entry_digest: string | null }
    | undefined,
  pos: { serial: number | bigint; op_id: string | null } | undefined,
  opPrefix: string,
  payload: Uint8Array,
): Promise<void> {
  const prevSeq = head ? Number(head.applied_seq) : 0;
  const prevDigest = head?.entry_digest || EMPTY_RECOVERY_CHECKPOINT.digest;
  const serial = (pos ? Number(pos.serial) : 0) + 1;
  const opId = `${opPrefix}-${serial}`;
  const appended = await log.append({
    ...fence,
    partition: "work",
    expectedPrevSeq: prevSeq,
    expectedPrevDigest: prevDigest,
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
  if (!appended.ok) throw new HubFixtureError(appended.code);
  db.run(
    sql`UPDATE partition_head SET applied_seq=${appended.value.seq},op_id=${opId},entry_digest=${appended.value.digest} WHERE p='work'`,
  );
  db.run(
    sql`UPDATE recovery_position SET serial=${serial},op_id=${opId} WHERE singleton=1`,
  );
}

/** Write rows into every person-naming Step 14 table through a single captured
 * `work` recovery-log entry on SQLite, then append it to `log`. */
export async function testWriteTopicRowsSqlite(
  sqlite: Database,
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  personNumber: string,
  sessionId: string,
) {
  const codec = recoveryRows(sqlite);
  const capture = codec.capture();
  sqlite.run("BEGIN IMMEDIATE");
  let payload: Uint8Array;
  try {
    const take = capture("work");
    for (const stmt of topicPersonWriteStatements(personNumber, sessionId)) {
      db.run(stmt);
    }
    payload = take();
    const head = sqlite
      .query<{ applied_seq: number; entry_digest: string | null }, []>(
        "SELECT applied_seq,entry_digest FROM partition_head WHERE p='work'",
      )
      .get();
    const pos = sqlite
      .query<{ serial: number; op_id: string | null }, []>(
        "SELECT serial,op_id FROM recovery_position WHERE singleton=1",
      )
      .get();
    await appendWorkPayload(
      db,
      log,
      fence,
      head ?? undefined,
      pos ?? undefined,
      "test-topic-write",
      payload,
    );
    sqlite.run("COMMIT");
    return payload;
  } catch (error) {
    if (sqlite.inTransaction) sqlite.run("ROLLBACK");
    throw error;
  }
}

/** Write rows into every person-naming Step 14 table through a single captured
 * `work` recovery-log entry on PostgreSQL, then append it to `log`. */
export async function testWriteTopicRowsPostgres(
  pg: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  personNumber: string,
  sessionId: string,
) {
  for (const text of RECORDING) pg.run(text);
  const codec = postgresRecoveryRows(pg);
  pg.run(sql`BEGIN`);
  let payload: Uint8Array;
  try {
    const take = codec.capture("work");
    for (const stmt of topicPersonWriteStatements(personNumber, sessionId)) {
      pg.run(stmt);
    }
    payload = take();
    const [head] = pg.all<{ applied_seq: bigint; entry_digest: string | null }>(
      sql`SELECT applied_seq,entry_digest FROM partition_head WHERE p='work'`,
    );
    const [pos] = pg.all<{ serial: bigint; op_id: string | null }>(
      sql`SELECT serial,op_id FROM recovery_position WHERE singleton=1`,
    );
    await appendWorkPayload(
      pg,
      log,
      fence,
      head,
      pos,
      "test-topic-pg-write",
      payload,
    );
    pg.run(sql`COMMIT`);
    return payload;
  } catch (error) {
    try {
      pg.run(sql`ROLLBACK`);
    } catch {
      // already rolled back
    }
    throw error;
  }
}

/** Collect all permanent text (payload + metadata) from every recovery-log
 * entry across `directory` and `work` partitions. */
export async function allLogEntryTexts(
  log: HostedRecoveryLog,
  fence: RecoveryFence,
): Promise<string[]> {
  const texts: string[] = [];
  for (const partition of ["directory", "work"]) {
    const tail = await log.readTail({
      ...fence,
      partition,
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    });
    if (!tail.ok) throw new HubFixtureError(tail.code);
    for (const entry of tail.value.entries) {
      texts.push(
        new TextDecoder("utf-8", { fatal: true }).decode(entry.payload),
        entry.decidedTransition,
        entry.opId,
        entry.retryKey ?? "",
      );
    }
  }
  return texts;
}

export function assertNoIdentifierInTexts(
  texts: readonly string[],
  forbidden: readonly string[],
) {
  const joined = texts.join("\n");
  for (const needle of forbidden) {
    if (joined.includes(needle)) {
      throw new HubFixtureError(
        `Permanent recovery log leaked identifier: ${needle}`,
      );
    }
  }
}

/** Build a deterministic-then-random RNG for testing collision handling. */
export function riggedRandom(
  scripted: readonly Buffer[],
): (size: number) => Buffer {
  let at = 0;
  return (size: number) => {
    const next = scripted[at++];
    if (next && next.length === size) return Buffer.from(next);
    return randomBytes(size);
  };
}

/** Open a paired PostgreSQL 18 Hub DB + PostgreSQL 18 recovery log (with
 * synchronous standby).
 * Each PostgreSQL recovery log and each coordinator can open up to 10 sessions.
 * Dispose each fixture as soon as its case finishes so the next case can reuse
 * the freed slots.
 */
export async function postgresHubAndLog(address: string) {
  const [hubRes, recRes] = await Promise.allSettled([
    disposableDatabase(address, "storage", [], "C"),
    recoveryDatabase(instance.instanceId, ["directory", "work"]),
  ]);
  if (hubRes.status === "rejected" || recRes.status === "rejected") {
    if (hubRes.status === "fulfilled")
      await hubRes.value[Symbol.asyncDispose]();
    if (recRes.status === "fulfilled")
      await recRes.value[Symbol.asyncDispose]();
    throw hubRes.status === "rejected"
      ? hubRes.reason
      : (recRes as PromiseRejectedResult).reason;
  }
  const hubDb = hubRes.value;
  const recDb = recRes.value;
  await provisionPostgres({
    url: hubDb.url.href,
    instance,
    timeoutMs: 5_000,
  });
  await hubDb.owner`UPDATE instance_root SET quarantine_until=1`;
  const log = recDb.use(
    openPostgresRecoveryLog(recDb.login("writer"), { timeoutMs: 5_000 }),
  );
  const coordinator = recDb.use(
    openPostgresRecoveryCoordinator(recDb.login("operator"), {
      timeoutMs: 5_000,
    }),
  );
  const open = async (
    reason: "reconcile" | "restore",
    expectedFence: RecoveryFence,
    random?: (size: number) => Uint8Array,
    targetUrl = hubDb.url.href,
  ): Promise<RecoveredHubStorage> => {
    const opened = await recoverPostgresStorage(
      { url: targetUrl, instance, timeoutMs: 5_000 },
      {
        log,
        coordinator,
        expectedFence,
        reason,
        now: () => 1_000,
        ...(random ? { random } : {}),
      },
    );
    if (!opened.ok) throw new HubFixtureError(opened.code);
    return opened.value;
  };
  return {
    hubDb,
    recDb,
    log,
    coordinator,
    open,
    async cloneEmptyHubDb(): Promise<{
      owner: SQL;
      url: URL;
      [Symbol.asyncDispose](): Promise<void>;
    }> {
      const fresh = await disposableDatabase(address, "storage", [], "C");
      await provisionPostgres({
        url: fresh.url.href,
        instance,
        timeoutMs: 5_000,
      });
      await fresh.owner`UPDATE instance_root SET quarantine_until=1`;
      return fresh;
    },
    async [Symbol.asyncDispose]() {
      await recDb[Symbol.asyncDispose]();
      await hubDb[Symbol.asyncDispose]();
    },
  };
}

/** Open a SQLite recovery fixture Hub with optional injected RNG. */
export async function openSqliteHub(
  f: ReturnType<typeof recoveryFixture>,
  reason: "reconcile" | "restore" = "reconcile",
  expectedFence: RecoveryFence = initial,
  random?: (size: number) => Uint8Array,
): Promise<RecoveredHubStorage> {
  const opened = await recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence,
    reason,
    now: () => 1_000,
    ...(random ? { random } : {}),
  });
  if (!opened.ok) throw new HubFixtureError(opened.code);
  return opened.value;
}

export function assertValidTopicPersonNumber(
  value: unknown,
): asserts value is string {
  if (typeof value !== "string" || !isTopicPersonId(value)) {
    throw new HubFixtureError(`Expected person:<32-hex>, got ${String(value)}`);
  }
}
