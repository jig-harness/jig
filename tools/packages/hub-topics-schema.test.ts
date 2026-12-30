// Schema 14 (topics, decisions, tasks and the shelf): database-enforced
// refusals, filled v13 -> v14 upgrades, recovery-log replay of all 16 tables,
// SQLite ways back (13/12/7) and `topics_used` refusal, reader query plans and
// membership/role enforcement on SQLite and PostgreSQL, absence of any topic
// operation/route/tool, and SIGKILL mid-migration recovery on both engines.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { type SQL as DrizzleSQL, sql } from "drizzle-orm/sql";
import { admin } from "../../packages/protocol/src/bindings/admin.ts";
import { browser } from "../../packages/protocol/src/bindings/browser.ts";
import { cli } from "../../packages/protocol/src/bindings/cli.ts";
import { host } from "../../packages/protocol/src/bindings/host.ts";
import { integration } from "../../packages/protocol/src/bindings/integration.ts";
import { mcp } from "../../packages/protocol/src/bindings/mcp.ts";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import { mountedRoutes } from "../../packages/hub/src/server/routes.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import {
  postgresRecoveryRows,
  RECORDING,
} from "../../packages/hub/src/storage/postgres/row-changes.ts";
import {
  migratePostgresHub,
  requirePostgresHub,
} from "../../packages/hub/src/storage/postgres/schema.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import {
  RECORDED_TABLES,
  recoveryRows,
} from "../../packages/hub/src/storage/row-changes.ts";
import {
  BEFORE_HEAD_CHANGES,
  BEFORE_ROLLOUTS,
  BEFORE_TOPICS,
  migrateHub,
  migrations,
  requireHubSchema,
  TOPIC_TABLES,
  withoutHeadChanges,
  withoutRollouts,
  withoutTopics,
} from "../../packages/hub/src/storage/schema.ts";
import { topicReadOperations } from "../../packages/hub/src/storage/topics-reads.ts";
import {
  HUB_APPLICATION_ID,
  HUB_SCHEMA_VERSION,
} from "../../packages/hub/src/storage/version.ts";
import {
  expectSpawnExit,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const root = join(import.meta.dirname, "../..");

import {
  ALL_SIXTEEN_WRITES,
  FILLED_V13_SEED,
  FORBIDDEN_INSERTS,
  pgDump,
  READER_DATASET,
  runAllReaders,
  seedSqliteVersion,
  sqliteDump,
  sqliteTableNames,
  TOPIC_SEED,
  VALID_TWINS,
} from "./hub-topics-fixture.ts";

test("SQLite refuses every forbidden topic, decision and shelf insert", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  expect(HUB_SCHEMA_VERSION).toBe(14);
  db.exec(TOPIC_SEED);
  for (const [what, statement] of FORBIDDEN_INSERTS) {
    expect(() => db.exec(statement), `SQLite must refuse ${what}`).toThrow();
  }
  db.exec(VALID_TWINS);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

  // Without PRAGMA foreign_keys=ON, SQLite does not enforce foreign keys
  // (why the schema chapter's instructions must turn them on).
  using noFk = new Database(":memory:");
  for (const step of migrations) noFk.exec(step);
  noFk.exec(TOPIC_SEED);
  noFk.exec(
    `INSERT INTO ask_link VALUES ('work','t1','a1','blocks','a-other','',0)`,
  );
  noFk.exec(
    `INSERT INTO ask_answer VALUES ('work','a1',1,99,'cd1','opt1','u-owner',NULL,'browser',NULL,110,NULL,NULL)`,
  );
  expect(noFk.query("PRAGMA foreign_key_check").all().length).toBeGreaterThan(
    0,
  );
});

test.skipIf(!address)(
  "PostgreSQL refuses every forbidden topic, decision and shelf insert",
  async () => {
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const pg = database.owner;
    await migratePostgresHub(pg);
    await pg.unsafe(TOPIC_SEED).simple();
    for (const [what, statement] of FORBIDDEN_INSERTS) {
      const code = await pg.unsafe(statement).then(
        () => "accepted",
        (error: { errno?: unknown }) => String(error.errno),
      );
      expect(code, `PostgreSQL must refuse ${what}`).toMatch(/^23/);
    }
    await pg.unsafe(VALID_TWINS).simple();
    await requirePostgresHub(pg);
  },
  60_000,
);

test("upgrading a filled schema 13 SQLite database keeps every earlier row byte for byte", () => {
  using db = seedSqliteVersion(13);
  db.exec(FILLED_V13_SEED);
  const beforeTables = sqliteTableNames(db);
  for (const t of TOPIC_TABLES) expect(beforeTables).not.toContain(t);
  const before = sqliteDump(db, beforeTables);
  expect(before.head_change?.length).toBe(1);

  migrateHub(db);
  requireHubSchema(db);
  expect(Number(db.query("PRAGMA main.user_version").values()[0]?.[0])).toBe(
    14,
  );
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(sqliteDump(db, beforeTables)).toEqual(before);
  for (const table of TOPIC_TABLES) {
    expect(db.query(`SELECT count(*) AS n FROM "${table}"`).get()).toEqual({
      n: 0,
    });
  }
});

test.skipIf(!address)(
  "upgrading a filled schema 13 PostgreSQL database keeps every earlier row byte for byte",
  async () => {
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const pg = database.owner;
    await migratePostgresHub(pg, { target: 13 });
    await pg.unsafe(FILLED_V13_SEED).simple();
    const beforeTables = (
      await pg.unsafe(
        "SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND relname<>'hub_schema' ORDER BY relname",
      )
    ).map((r: { relname: string }) => r.relname);
    for (const t of TOPIC_TABLES) expect(beforeTables).not.toContain(t);
    const before = await pgDump(pg, beforeTables);
    expect(before.head_change?.length).toBe(1);

    await migratePostgresHub(pg);
    await requirePostgresHub(pg);
    const [ver] = await pg`SELECT version FROM hub_schema WHERE singleton=1`;
    expect(Number(ver.version)).toBe(14);
    expect(await pgDump(pg, beforeTables)).toEqual(before);
    for (const table of TOPIC_TABLES) {
      const [row] = await pg.unsafe(`SELECT count(*) AS n FROM "${table}"`);
      expect(Number(row.n)).toBe(0);
    }
  },
  60_000,
);

test("every schema 14 table is recorded in the recovery log and replayed identically on SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-topics-replay-sqlite-"));
  try {
    const logPath = join(dir, "anchor.sqlite");
    createSqliteRecoveryLog(logPath, instance.instanceId);
    using log = openSqliteRecoveryLog(logPath);
    using srcInit = new Database(":memory:");
    migrateHub(srcInit);
    using src = Database.deserialize(srcInit.serialize(), {
      safeIntegers: true,
    });
    src.exec("PRAGMA foreign_keys = ON");
    const lite = drizzle(src);
    const rows = recoveryRows(src);
    const capture = rows.capture();

    // Wrong partition is refused before append.
    src.exec("BEGIN");
    const bad = capture("directory");
    lite.run(sql`INSERT INTO topics_used VALUES (1,1000)`);
    expect(() => bad()).toThrow("invalid recovery row change");
    src.exec("ROLLBACK");

    // Test-only writer records all 16 new tables in one work-partition entry.
    src.exec("BEGIN");
    const take = capture("work");
    for (const stmt of ALL_SIXTEEN_WRITES) lite.run(stmt);
    const payload = take();
    src.exec("COMMIT");

    using coord = openSqliteRecoveryCoordinator(logPath);
    const advanced = await coord.advanceFence(
      {
        instanceId: instance.instanceId,
        recoveryEpoch: 0,
        coordinatorFenceToken: 1,
      },
      "reconcile",
    );
    expect(advanced.ok).toBe(true);
    if (!advanced.ok) throw new Error(advanced.code);
    const fence = advanced.value;
    const appended = await log.append({
      ...fence,
      partition: "work",
      expectedPrevSeq: EMPTY_RECOVERY_CHECKPOINT.seq,
      expectedPrevDigest: EMPTY_RECOVERY_CHECKPOINT.digest,
      version: 1,
      opId: "test-topics-write-1",
      retryKey: null,
      payloadDigest: digestBytes(payload),
      payload,
      decidedTransition: "test-topics-write",
    });
    expect(appended.ok).toBe(true);

    // Restore into a fresh v14 SQLite copy from the recovery log alone.
    using dstInit = new Database(":memory:");
    migrateHub(dstInit);
    using dst = Database.deserialize(dstInit.serialize(), {
      safeIntegers: true,
    });
    dst.exec("PRAGMA foreign_keys = ON");
    const replayed = await log.readTail({
      ...fence,
      partition: "work",
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    });
    expect(replayed.ok).toBe(true);
    if (!replayed.ok) throw new Error(replayed.code);
    const [entry] = replayed.value.entries;
    if (!entry) throw new Error("missing replayed entry");
    expect(replayed.value.entries).toHaveLength(1);
    recoveryRows(dst).apply("work", entry.payload);

    expect(dst.query("PRAGMA foreign_key_check").all()).toEqual([]);
    const allTables = [...RECORDED_TABLES];
    expect(sqliteDump(dst, allTables)).toEqual(sqliteDump(src, allTables));
    for (const table of TOPIC_TABLES) {
      expect(
        (
          dst.query(`SELECT count(*) AS n FROM "${table}"`).get() as {
            n: bigint;
          }
        ).n,
      ).toBeGreaterThan(0n);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!address)(
  "every schema 14 table is recorded in the recovery log and replayed identically on PostgreSQL",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-topics-replay-pg-"));
    try {
      const logPath = join(dir, "anchor.sqlite");
      createSqliteRecoveryLog(logPath, instance.instanceId);
      using log = openSqliteRecoveryLog(logPath);
      await using srcDb = await disposableDatabase(
        address ?? "",
        "storage",
        [],
        "C",
      );
      await using dstDb = await disposableDatabase(
        address ?? "",
        "storage",
        [],
        "C",
      );
      const srcCfg = { url: srcDb.url.href, instance, timeoutMs: 30_000 };
      const dstCfg = { url: dstDb.url.href, instance, timeoutMs: 30_000 };
      await provisionPostgres(srcCfg);
      await provisionPostgres(dstCfg);
      using src = await openPostgresStorage(srcCfg);
      using dst = await openPostgresStorage(dstCfg);
      for (const text of RECORDING) src.db.run(text);

      const srcCodec = postgresRecoveryRows(src.db);
      src.db.run(sql`BEGIN`);
      const take = srcCodec.capture("work");
      for (const stmt of ALL_SIXTEEN_WRITES) src.db.run(stmt);
      const payload = take();
      src.db.run(sql`COMMIT`);

      using coord = openSqliteRecoveryCoordinator(logPath);
      const advanced = await coord.advanceFence(
        {
          instanceId: instance.instanceId,
          recoveryEpoch: 0,
          coordinatorFenceToken: 1,
        },
        "reconcile",
      );
      expect(advanced.ok).toBe(true);
      if (!advanced.ok) throw new Error(advanced.code);
      const fence = advanced.value;
      const appended = await log.append({
        ...fence,
        partition: "work",
        expectedPrevSeq: EMPTY_RECOVERY_CHECKPOINT.seq,
        expectedPrevDigest: EMPTY_RECOVERY_CHECKPOINT.digest,
        version: 1,
        opId: "test-topics-pg-1",
        retryKey: null,
        payloadDigest: digestBytes(payload),
        payload,
        decidedTransition: "test-topics-pg",
      });
      expect(appended.ok).toBe(true);

      const replayed = await log.readTail({
        ...fence,
        partition: "work",
        localHead: EMPTY_RECOVERY_CHECKPOINT,
      });
      expect(replayed.ok).toBe(true);
      if (!replayed.ok) throw new Error(replayed.code);
      const [entry] = replayed.value.entries;
      if (!entry) throw new Error("missing replayed entry");
      expect(replayed.value.entries).toHaveLength(1);
      dst.db.run(sql`BEGIN`);
      postgresRecoveryRows(dst.db).apply("work", entry.payload);
      dst.db.run(sql`COMMIT`);

      const allTables = [...RECORDED_TABLES];
      expect(await pgDump(dstDb.owner, allTables)).toEqual(
        await pgDump(srcDb.owner, allTables),
      );
      for (const table of TOPIC_TABLES) {
        const [row] = await dstDb.owner.unsafe(
          `SELECT count(*) AS n FROM "${table}"`,
        );
        expect(Number(row.n)).toBeGreaterThan(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

test("SQLite returns to schema 13, 12 and 7 when unused, refuses once topics_used has a row, and PostgreSQL stays forward-only", () => {
  const schemaOf = (db: Database) =>
    db
      .query(
        "SELECT type,name,sql FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name",
      )
      .values();

  // Empty tables: return to 13, upgrade back to 14, return to 12, upgrade, return to 7
  using db = seedSqliteVersion(13);
  db.exec(FILLED_V13_SEED);
  const v13Schema = schemaOf(db);
  const v13Tables = sqliteTableNames(db);
  const v13Rows = sqliteDump(db, v13Tables);
  migrateHub(db);
  expect(withoutTopics(db)).toBeUndefined();
  expect(Number(db.query("PRAGMA main.user_version").values()[0]?.[0])).toBe(
    BEFORE_TOPICS,
  );
  expect(schemaOf(db)).toEqual(v13Schema);
  expect(sqliteDump(db, v13Tables)).toEqual(v13Rows);

  migrateHub(db);
  using v12Ref = seedSqliteVersion(12);
  expect(withoutHeadChanges(db)).toBeUndefined();
  expect(Number(db.query("PRAGMA main.user_version").values()[0]?.[0])).toBe(
    BEFORE_HEAD_CHANGES,
  );
  expect(schemaOf(db)).toEqual(schemaOf(v12Ref));

  using empty = new Database(":memory:");
  migrateHub(empty);
  using v7Ref = seedSqliteVersion(7);
  expect(withoutRollouts(empty)).toBeUndefined();
  expect(Number(empty.query("PRAGMA main.user_version").values()[0]?.[0])).toBe(
    BEFORE_ROLLOUTS,
  );
  expect(schemaOf(empty)).toEqual(schemaOf(v7Ref));

  // Refusal after a first write that was deleted again (leaving only topics_used)
  migrateHub(empty);
  empty.exec(`
    INSERT INTO topics_used VALUES (1,500);
    INSERT INTO topic VALUES ('work','t1','active','off',1,1,0,0,1,'td',500,NULL);
    DELETE FROM topic WHERE topic_id='t1';
  `);
  expect(empty.query("SELECT count(*) AS n FROM topic").get()).toEqual({
    n: 0,
  });
  expect(withoutTopics(empty)).toBe("topics_used");
  expect(withoutHeadChanges(empty)).toBe("topics_used");
  expect(withoutRollouts(empty)).toBe("topics_used");
  expect(Number(empty.query("PRAGMA main.user_version").values()[0]?.[0])).toBe(
    14,
  );
  requireHubSchema(empty);

  // PostgreSQL goes forward only via CLI `provision <config> --schema 13`.
  const dir = mkdtempSync(join(tmpdir(), "jig-topics-pg-return-"));
  try {
    const urlFile = join(dir, "db-url");
    const keyFile = join(dir, "signing.key");
    const relayFile = join(dir, "relay.js");
    writeFileSync(
      urlFile,
      "postgres://hub_owner@127.0.0.1:5432/jig_hub_test\n",
      {
        mode: 0o600,
      },
    );
    writeFileSync(keyFile, "placeholder-key\n", { mode: 0o600 });
    writeFileSync(relayFile, "// relay\n");
    const digest = "a".repeat(64);
    const cfg = join(dir, "hub.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        instanceId: instance.instanceId,
        generation: instance.generation,
        databaseUrlFile: urlFile,
        statePath: join(dir, "state"),
        signingKeyFile: keyFile,
        recoveryLogPath: join(dir, "log.sqlite"),
        authMode: "hub",
        dashboardOrigin: "https://hub.example.test",
        listeners: {
          webhooks: { hostname: "127.0.0.1", port: 0 },
          feed: { hostname: "127.0.0.1", port: 0 },
          host: { hostname: "127.0.0.1", port: 0 },
          auth: { hostname: "127.0.0.1", port: 0 },
        },
        shutdownMs: 1000,
        expectedPackageDigest: digest,
        compatiblePackageDigests: [digest],
        expectedManifestDigest: digest,
        relayPath: relayFile,
        expectedRelayDigest: digest,
      }),
    );
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(root, "packages/hub/src/main.ts"),
        "provision",
        cfg,
        "--schema",
        "13",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1, "postgres --schema 13");
    expect(new TextDecoder().decode(run.stderr)).toContain("PostgreSQL");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function assertReaderResults(result: ReturnType<typeof runAllReaders>) {
  // Ordering with NULLS LAST & blocked/archived exclusion
  expect(result.ownerWaiting).toEqual([
    "a-priv",
    "a-stop-due",
    "a-stop-nodue",
    "a-due-early",
    "a-due-none",
    "a-protected",
  ]);
  expect(result.ownerWaitingCount).toBe(6);
  expect(result.askedWaiting).toEqual(["a-asked-open"]);
  expect(result.outsiderWaiting).toEqual([]);
  expect(result.outsiderWaitingCount).toBe(0);

  // Answer eligibility: owner, assignee, blocked, protected, task, outsider
  expect(result.answerableOwnerOwn).toBe("a-stop-due");
  expect(result.answerableOwnerForAsked).toBe("a-asked-open");
  expect(result.answerableMemberForOther).toBeUndefined();
  expect(result.answerableBlocked).toBeUndefined();
  expect(result.answerableProtected).toBeUndefined();
  expect(result.answerableTask).toBe("a-task");
  expect(result.answerableOutsider).toBeUndefined();

  // Topic page asks & counts: closed_ms NULLS LAST, asked sees only their own, outsider gets 0
  expect(result.pageOwner).toEqual([
    "a-stop-due",
    "a-stop-nodue",
    "a-due-early",
    "a-due-none",
    "a-blocked",
    "a-protected",
    "a-asked-open",
    "a-task",
    "a-d41",
  ]);
  expect(result.pageOwnerCount).toBe(9);
  expect(result.pageAsked).toEqual(["a-asked-open", "a-d41"]);
  expect(result.pageAskedCount).toBe(2);
  expect(result.pageOutsider).toEqual([]);
  expect(result.pageOutsiderCount).toBe(0);

  // Timeline (Owner and May lead only until journal events are marked) & topic shelf
  expect(result.timelineOwner).toEqual([1, 2]);
  expect(result.timelineLead).toEqual([1, 2]);
  expect(result.timelineMember).toEqual([]);
  expect(result.timelineAsked).toEqual([]);
  expect(result.timelineOutsider).toEqual([]);
  expect(result.shelfMember).toEqual(["sh-pinned@1", "sh-shared@3"]);
  expect(result.shelfAsked).toEqual([]);
  expect(result.shelfOutsider).toEqual([]);

  // Subject links, effects, D41, answer evidence
  expect(result.subjectOwner).toEqual(["a-priv", "a-stop-due", "a-asked-open"]);
  expect(result.subjectMember).toEqual(["a-stop-due", "a-asked-open"]);
  expect(result.subjectAsked).toEqual(["a-asked-open"]);
  expect(result.subjectOutsider).toEqual([]);
  expect(result.effectsMember).toEqual([
    {
      relation: "affects",
      peerId: "a-asked-open",
      optionId: "o1",
      closes: true,
    },
    { relation: "affects", peerId: "a-due-none", optionId: "o1", closes: true },
    { relation: "blocks", peerId: "a-blocked", optionId: "", closes: false },
  ]);
  // Asked cannot probe links of an ask addressed to someone else, nor see peers addressed to others
  expect(result.effectsAskedOnOwnerAsk).toEqual([]);
  expect(result.effectsAskedOnOwnAsk).toEqual([
    { relation: "affects", peerId: "a-d41", optionId: "o1", closes: true },
  ]);
  expect(result.effectsMemberOnAskedAsk).toEqual([
    { relation: "affects", peerId: "a-d41", optionId: "o1", closes: true },
    {
      relation: "affects",
      peerId: "a-stop-due",
      optionId: "o1",
      closes: false,
    },
  ]);
  expect(result.effectsOutsider).toEqual([]);
  expect(result.d41Member).toBe("a-d41");
  expect(result.d41Asked).toBe("a-d41");
  expect(result.d41OtherAsked).toBeUndefined();
  expect(result.d41Outsider).toBeUndefined();
  expect(result.evidenceAsked).toEqual(["sh-shared@1:o1"]);
  expect(result.evidenceAskedOldByOwner).toEqual([]);
  expect(result.evidenceMemberOldByOwner).toEqual(["sh-private@1:"]);
  expect(result.evidenceAskedCurrentByOwner).toEqual(["sh-pinned@1:"]);
  expect(result.evidenceOutsider).toEqual([]);

  // Subject link deduplication across roles and cross-topic guard (a.topic_id = sl.topic_id)
  expect(result.subjectDupAll).toEqual(["a-stop-due", "a-due-early"]);
  expect(result.subjectDupLimit2).toEqual(["a-stop-due", "a-due-early"]);
  expect(result.subjectCrossMember).toEqual([]);
  expect(result.subjectCrossOwner).toEqual([]);

  // Deleted topic hidden across all 9 readers; owner still opens own shelf item; archived stays readable
  expect(result.deletedPageMember).toEqual([]);
  expect(result.deletedCountAsked).toBe(0);
  expect(result.deletedTimelineOwner).toEqual([]);
  expect(result.deletedShelfMember).toEqual([]);
  expect(result.deletedSubjectOwner).toEqual([]);
  expect(result.deletedEffectsOwner).toEqual([]);
  expect(result.deletedByNumberOwner).toBeUndefined();
  expect(result.deletedEvidenceAsked).toEqual([]);
  expect(result.deletedShelfOpenMember).toBeUndefined();
  expect(result.deletedShelfOpenAsked).toBeUndefined();
  expect(result.deletedShelfOpenOwner).toBe("m-d1");
  expect(result.archivedPageOwner).toEqual(["a-arch"]);

  // Ban on still_digest (not just manifest_digest)
  expect(result.openOwnerStillBanned).toBe(true);
  expect(result.openMemberStillBanned).toBe(true);
  expect(result.openOwnerStillClean).toBe(false);

  // Shelf version access matrix
  expect(result.openOwnerPrivate).toBe("m-x1");
  expect(result.openMemberSharedV2).toBe("m-s2");
  expect(result.openMemberSharedV1Cited).toBe("m-s1");
  expect(result.openMemberPrivateCited).toBe("m-x1");
  expect(result.openMemberPinnedBanned).toBe(true);
  expect(result.openAskedCurrentCited).toBe("m-p1");
  expect(result.openAskedAnsweredCited).toBe("m-s1");
  expect(result.openAskedOldUnanswered).toBeUndefined();
  expect(result.openAskedOtherAskCited).toBeUndefined();
  expect(result.openAskedSharedUncited).toBeUndefined();
  expect(result.openOutsiderShared).toBeUndefined();
  expect(result.openOutsiderCited).toBeUndefined();
}

test("each topic reader uses its index on SQLite without ANALYZE and enforces membership and roles", () => {
  using base = new Database(":memory:");
  migrateHub(base);
  base.exec(READER_DATASET);
  using db = Database.deserialize(base.serialize(), { safeIntegers: true });
  db.exec("PRAGMA foreign_keys = ON");
  const inner = drizzle(db);
  const dialect = new SQLiteSyncDialect();
  const plans: string[][] = [];
  const spyDb: Queries = {
    all<T>(query: DrizzleSQL) {
      const compiled = dialect.sqlToQuery(query);
      const plan = db
        .query<{ detail: string }, SQLQueryBindings[]>(
          `EXPLAIN QUERY PLAN ${compiled.sql}`,
        )
        .all(...(compiled.params as SQLQueryBindings[]))
        .map(({ detail }) => detail);
      plans.push(plan);
      return inner.all<T>(query);
    },
    run(query: DrizzleSQL) {
      return inner.run(query);
    },
  };

  const reads = topicReadOperations(spyDb);
  const result = runAllReaders(reads);

  assertReaderResults(result);

  // Hold EVERY query plan: zero full table SCANs, every expected index used!
  expect(plans.length).toBeGreaterThan(20);
  const flat = plans.flat().join("\n");
  expect(flat).not.toMatch(/\bSCAN\b/);
  for (const requiredIndex of [
    "ask_waiting",
    "ask_link_peer",
    "sqlite_autoindex_topic_member_1",
    "ask_topic",
    "sqlite_autoindex_event_record_1",
    "topic_shelf_recent",
    "subject_entries",
    "sqlite_autoindex_ask_link_1",
    "sqlite_autoindex_ask_2",
    "sqlite_autoindex_ask_answer_1",
    "sqlite_autoindex_citation_1",
    "shelf_topics",
    "cited_by",
  ]) {
    expect(flat, `expected query plans to use ${requiredIndex}`).toContain(
      requiredIndex,
    );
  }
});

test.skipIf(!address)(
  "topic readers return the exact same rows and order on PostgreSQL as on SQLite",
  async () => {
    using liteInit = new Database(":memory:");
    migrateHub(liteInit);
    liteInit.exec(READER_DATASET);
    using lite = Database.deserialize(liteInit.serialize(), {
      safeIntegers: true,
    });
    lite.exec("PRAGMA foreign_keys = ON");
    const sqliteResult = runAllReaders(topicReadOperations(drizzle(lite)));

    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const config = { url: database.url.href, instance, timeoutMs: 30_000 };
    await provisionPostgres(config);
    await database.owner
      .unsafe(
        READER_DATASET.replace(
          "INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL);",
          "",
        ),
      )
      .simple();
    using store = await openPostgresStorage(config);
    const postgresResult = runAllReaders(topicReadOperations(store.db));
    assertReaderResults(postgresResult);
    expect(postgresResult).toEqual(sqliteResult);
  },
  60_000,
);

test("no operation, route, binding or tool offers topics or the shelf", () => {
  const forbidden = /\b(topic|topics|shelf)\b/i;
  const listeners = ["host", "feed", "auth", "webhooks"] as const;
  const mountedEntries = listeners.flatMap((listener) =>
    mountedRoutes(listener).flatMap(({ path, route }) => [
      [`${listener} path ${path}`, path],
      [`${listener} route ${route.name}`, route.name],
      ...("tool" in route && route.tool
        ? [[`${listener} tool ${route.tool}`, route.tool]]
        : []),
    ]),
  );
  const bindingEntries = Object.entries({
    admin,
    browser,
    cli,
    host,
    integration,
    mcp,
  }).flatMap(([audience, binding]) =>
    Object.values(binding.routes).flatMap((route) => [
      [`${audience} ${route.name}`, route.name],
      ...route.endpoints.flatMap((ep) => [
        [`${audience} ${ep.path}`, ep.path],
        ...(ep.mcpTool ? [[`${audience} ${ep.mcpTool}`, ep.mcpTool]] : []),
      ]),
    ]),
  );
  const registry = JSON.parse(
    readFileSync(
      join(root, "design/hub-protocol/schemas/registry.json"),
      "utf8",
    ),
  ) as { operations: { opId: string; kind: string; name?: string }[] };
  const registryEntries = registry.operations.flatMap((op) => [
    [op.opId, op.kind],
    ...(op.name ? [[op.opId, op.name]] : []),
  ]);

  const entries: readonly (readonly [string, string])[] = [
    ...mountedEntries.map(([k, v]): readonly [string, string] => [
      k ?? "",
      v ?? "",
    ]),
    ...bindingEntries.map(([k, v]): readonly [string, string] => [
      k ?? "",
      v ?? "",
    ]),
    ...registryEntries.map(([k, v]): readonly [string, string] => [
      k ?? "",
      v ?? "",
    ]),
  ];
  for (const [label, value] of entries) {
    expect(forbidden.test(value), label).toBe(false);
  }
});

test("SIGKILL in the middle of step 14 leaves schema 13 intact and a retry finishes on SQLite", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-topics-kill-sqlite-"));
  try {
    const dbPath = join(dir, "hub.sqlite");
    let beforeTables: string[] = [];
    let beforeRows: Record<string, string[]> = {};
    {
      using db = new Database(dbPath, { create: true, readwrite: true });
      db.exec("PRAGMA foreign_keys = ON");
      for (const step of migrations.slice(0, 13)) db.exec(step);
      db.exec(`PRAGMA main.application_id = ${HUB_APPLICATION_ID}`);
      db.exec("PRAGMA main.user_version = 13");
      db.exec(FILLED_V13_SEED);
      db.exec("PRAGMA journal_mode = WAL");
      beforeTables = sqliteTableNames(db);
      beforeRows = sqliteDump(db, beforeTables);
    }

    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { Database } from "bun:sqlite";
         import { migrateHub } from ${JSON.stringify(join(root, "packages/hub/src/storage/schema.ts"))};
         using db = new Database(${JSON.stringify(dbPath)}, { readwrite: true });
         migrateHub(db, () => process.kill(process.pid, "SIGKILL"));`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnKilled(child, "sqlite step 14 SIGKILL");

    {
      using db = new Database(dbPath, { readonly: true });
      expect(
        Number(db.query("PRAGMA main.user_version").values()[0]?.[0]),
      ).toBe(13);
      expect(sqliteTableNames(db)).toEqual(beforeTables);
      expect(sqliteDump(db, beforeTables)).toEqual(beforeRows);
    }

    provision({
      databasePath: dbPath,
      instance: {
        instanceId: "inst-v13",
        generation: 1,
        manifestDigest: "manifest-v13",
      },
    });
    {
      using db = new Database(dbPath, { readonly: true });
      requireHubSchema(db);
      expect(
        Number(db.query("PRAGMA main.user_version").values()[0]?.[0]),
      ).toBe(14);
      expect(sqliteDump(db, beforeTables)).toEqual(beforeRows);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!address)(
  "SIGKILL in the middle of step 14 leaves schema 13 intact and a retry finishes on PostgreSQL",
  async () => {
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const pg = database.owner;
    await migratePostgresHub(pg, { target: 13 });
    await pg.unsafe(FILLED_V13_SEED).simple();
    const beforeTables = (
      await pg.unsafe(
        "SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND relname<>'hub_schema' ORDER BY relname",
      )
    ).map((r: { relname: string }) => r.relname);
    const beforeRows = await pgDump(pg, beforeTables);

    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { SQL } from "bun";
         import { migratePostgresHub } from ${JSON.stringify(join(root, "packages/hub/src/storage/postgres/schema.ts"))};
         const sql = new SQL(${JSON.stringify(database.url.href)}, { max: 1 });
         await migratePostgresHub(sql, {
           beforeCommit: async () => { process.kill(process.pid, "SIGKILL"); },
         });`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnKilled(child, "postgres step 14 SIGKILL");

    // Wait briefly for PostgreSQL backend to notice closed socket and roll back.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const active = await pg.unsafe(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()",
      );
      if (active.length === 0) break;
      await Bun.sleep(25);
    }

    const [afterKillVer] =
      await pg`SELECT version FROM hub_schema WHERE singleton=1`;
    expect(Number(afterKillVer.version)).toBe(13);
    const afterKillTables = (
      await pg.unsafe(
        "SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND relname<>'hub_schema' ORDER BY relname",
      )
    ).map((r: { relname: string }) => r.relname);
    expect(afterKillTables).toEqual(beforeTables);
    expect(await pgDump(pg, beforeTables)).toEqual(beforeRows);

    await migratePostgresHub(pg);
    await requirePostgresHub(pg);
    const [finalVer] =
      await pg`SELECT version FROM hub_schema WHERE singleton=1`;
    expect(Number(finalVer.version)).toBe(14);
    expect(await pgDump(pg, beforeTables)).toEqual(beforeRows);
  },
  60_000,
);
