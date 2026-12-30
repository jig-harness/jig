// Acceptance suite for #5702: random topic person numbers in the permanent log,
// erasable joining entries outside the permanent log, restore with and without
// joining entries, concurrent sign-in, schema-driven guard, index plans, and
// ADR-0039 / design status accuracy on SQLite and PostgreSQL 18.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admin } from "../../packages/protocol/src/bindings/admin.ts";
import { browser } from "../../packages/protocol/src/bindings/browser.ts";
import { cli } from "../../packages/protocol/src/bindings/cli.ts";
import { host } from "../../packages/protocol/src/bindings/host.ts";
import { integration } from "../../packages/protocol/src/bindings/integration.ts";
import { mcp } from "../../packages/protocol/src/bindings/mcp.ts";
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
import { mountedRoutes } from "../../packages/hub/src/server/routes.ts";
import { connect } from "../../packages/hub/src/storage/connection.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { openPostgresStorage } from "../../packages/hub/src/storage/postgres/connection.ts";
import { recoverPostgresStorage } from "../../packages/hub/src/storage/postgres/recovery-store.ts";
import { migratePostgresHub } from "../../packages/hub/src/storage/postgres/schema.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import {
  RECORDED_TABLES,
  recoveryRows,
} from "../../packages/hub/src/storage/row-changes.ts";
import {
  BEFORE_TOPICS,
  migrateHub,
  migrations,
  withoutTopics,
} from "../../packages/hub/src/storage/schema.ts";
import {
  auditTopicPersonSchema,
  generateTopicPersonId,
  generateTopicSessionId,
  topicPersonObject,
} from "../../packages/hub/src/storage/topic-person-schema.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import { initial } from "../design/hub-storage-recovery-fixture.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  ALICE_PRINCIPAL,
  BOB_PRINCIPAL,
  assertValidTopicPersonNumber,
  postgresHubAndLog,
  riggedRandom,
  testWriteTopicRowsPostgres,
} from "./hub-topic-people-fixture.ts";
import { asAlice, hello, terms } from "./hub-viewer-requests.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const root = join(import.meta.dirname, "../..");

import {
  runRemoveTopicPersonSqlite,
  runRestoreTopicPeoplePostgres,
  runRestoreTopicPeopleSqlite,
  runWriteTopicRowsPostgres,
  runWriteTopicRowsSqlite,
} from "./hub-topic-people-cases.ts";
import {
  runDoubledEntryRefusedPostgres,
  runDoubledEntryRefusedSqlite,
  runNoReuseOnMissingEvidencePostgres,
  runNoReuseOnMissingEvidenceSqlite,
  runRandomnessGuardPostgres,
  runRandomnessGuardSqlite,
  runTopicViewerReadersPostgres,
  runTopicViewerReadersSqlite,
} from "./hub-topic-people-r2-cases.ts";
import {
  assertStrictTopicSchemaCases,
  runDamagedEntryIsolationPostgres,
  runDamagedEntryIsolationSqlite,
  runSinglePassHydratePostgres,
  runSinglePassHydrateSqlite,
  runUnreadableStoreBindsNothingPostgres,
  runUnreadableStoreBindsNothingSqlite,
} from "./hub-topic-people-r2-resilience.ts";
import {
  runDamagedEntryRecoveryPostgres,
  runDamagedEntryRecoverySqlite,
} from "./hub-topic-people-r3-damage.ts";

test("writes every person-naming topic table with a random number and leaves no person identifier in the SQLite recovery log", () =>
  runWriteTopicRowsSqlite());

test.skipIf(!address)(
  "writes every person-naming topic table with a random number and leaves no person identifier in the PostgreSQL recovery log",
  () => runWriteTopicRowsPostgres(address ?? ""),
  60_000,
);

test("restoring SQLite from backup and log keeps the same person number, while restoring without the joining entry grants nobody access", () =>
  runRestoreTopicPeopleSqlite());

test.skipIf(!address)(
  "restoring PostgreSQL from backup and log keeps the same person number, while restoring without the joining entry grants nobody access",
  () => runRestoreTopicPeoplePostgres(address ?? ""),
  60_000,
);

test("removing the joining entry on SQLite keeps the number with the choice and leads to nobody", () =>
  runRemoveTopicPersonSqlite());

test.skipIf(!address)(
  "removing the joining entry on PostgreSQL keeps the number with the choice and leads to nobody",
  async () => {
    await using env = await postgresHubAndLog(address ?? "");
    let aliceNum: string;
    let fence: RecoveryFence;
    {
      using hub = await env.open("reconcile", initial);
      const ensured = await hub.ensureTopicPerson(ALICE_PRINCIPAL);
      expect(ensured.ok).toBe(true);
      if (!ensured.ok) throw new Error(ensured.code);
      assertValidTopicPersonNumber(ensured.personNumber);
      aliceNum = ensured.personNumber;
      fence = hub.fence;
      await hub.stop();
    }
    {
      using opened = await openPostgresStorage({
        url: env.hubDb.url.href,
        instance,
        timeoutMs: 5_000,
      });
      await testWriteTopicRowsPostgres(
        opened.db,
        env.log,
        fence,
        aliceNum,
        generateTopicSessionId(randomBytes),
      );
    }
    {
      using hub = await env.open("reconcile", fence);
      expect(await hub.removeTopicPerson(aliceNum)).toMatchObject({
        ok: true,
        changed: true,
      });
      expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await hub.findTopicPrincipal(aliceNum)).toEqual({
        ok: true,
        value: undefined,
      });
      await hub.stop();
    }
    const [answer] = await env.hubDb.owner<{ actor: string }[]>`
      SELECT actor FROM ask_answer WHERE ask_id='a-1' AND answer_no=1`;
    expect(answer?.actor).toBe(aliceNum);
    const ev = await env.recDb.owner`
      SELECT 1 FROM public.recovery_evidence WHERE object_id=${topicPersonObject(aliceNum)}`;
    expect(ev).toHaveLength(0);
  },
  60_000,
);

test("signing the same person in twice and two people at once gives one unique number each on SQLite and never shows it in any reply", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob.secret@example.com",
  });

  // Signing in alone creates ZERO topic-person entries in the permanent log.
  const [s1, s2] = await Promise.all([
    hub.viewers.openSession("front:alice:40example.com"),
    hub.viewers.openSession("front:alice:40example.com"),
  ]);
  expect(await hub.hub.findTopicPerson("front:alice:40example.com")).toEqual({
    ok: true,
    value: undefined,
  });
  {
    const { sqlite } = connect(hub.config);
    try {
      const preCount = sqlite
        .query<{ n: bigint }, []>(
          "SELECT count(*) AS n FROM event_record WHERE p='directory' AND family='topic-person'",
        )
        .get();
      expect(Number(preCount?.n)).toBe(0);
    } finally {
      sqlite.close();
    }
  }

  // Same person concurrently ensured twice -> one number, bound outside the log.
  const [a1, a2] = await Promise.all([
    hub.hub.ensureTopicPerson("front:alice:40example.com"),
    hub.hub.ensureTopicPerson("front:alice:40example.com"),
  ]);
  expect(a1.ok && a2.ok).toBe(true);
  if (!a1.ok || !a2.ok) throw new Error("ensure failed");
  assertValidTopicPersonNumber(a1.personNumber);
  expect(a2.personNumber).toBe(a1.personNumber);
  const n1 = { ok: true as const, value: a1.personNumber };

  // Sequential sign-in again -> exact same number found on lookup.
  const s3 = await hub.viewers.openSession("front:alice:40example.com");
  expect(await hub.hub.findTopicPerson("front:alice:40example.com")).toEqual({
    ok: true,
    value: n1.value,
  });

  // Two people sign in at the same moment and resolve concurrently -> one unique number each.
  const bobPrincipal = "front:bob.secret:40example.com";
  await Promise.all([
    hub.viewers.openSession("front:alice:40example.com"),
    hub.viewers.openSession(bobPrincipal),
  ]);
  const [a3, b1] = await Promise.all([
    hub.hub.ensureTopicPerson("front:alice:40example.com"),
    hub.hub.ensureTopicPerson(bobPrincipal),
  ]);
  expect(a3.ok && b1.ok).toBe(true);
  if (!a3.ok || !b1.ok) throw new Error("concurrent ensure failed");
  expect(a3.personNumber).toBe(n1.value);
  assertValidTopicPersonNumber(b1.personNumber);
  expect(b1.personNumber).not.toBe(n1.value);
  const n2 = { ok: true as const, value: b1.personNumber };

  // Binding writes ZERO event_record rows in the permanent log.
  const { sqlite } = connect(hub.config);
  try {
    const count = sqlite
      .query<{ n: bigint }, []>(
        "SELECT count(*) AS n FROM event_record WHERE p='directory' AND family='topic-person'",
      )
      .get();
    expect(Number(count?.n)).toBe(0);
  } finally {
    sqlite.close();
  }

  // Two Hubs of one person get two distinct random numbers
  using scratch2 = enrollmentScratch();
  await using hub2 = await openHub(scratch2, "hub-two");
  await hub2.admin.allowViewer(terms);
  await hub2.viewers.openSession("front:alice:40example.com");
  const otherEnsured = await hub2.hub.ensureTopicPerson(
    "front:alice:40example.com",
  );
  expect(otherEnsured.ok).toBe(true);
  if (otherEnsured.ok) expect(otherEnsured.personNumber).not.toBe(n1.value);

  // No reply anywhere shows the random person number
  const helloReply = await hello(hub, asAlice);
  const viewersReply = hub.admin.viewers();
  const signInReply = hub.admin.signIn();
  const allReplies = JSON.stringify({
    s1,
    s2,
    s3,
    helloReply,
    viewersReply,
    signInReply,
  });
  expect(allReplies).not.toContain(n1.value);
  expect(allReplies).not.toContain(n2.value);

  // Way back to schema 13 still works after OIDC sign-ins while no topic is written
  await hub.hub.stop();
  const dbBack = new Database(hub.config.databasePath, { readwrite: true });
  try {
    expect(withoutTopics(dbBack)).toBeUndefined();
  } finally {
    dbBack.close();
  }
});

test.skipIf(!address)(
  "signing the same person in twice and two people at once gives one unique number each on PostgreSQL",
  async () => {
    await using env = await postgresHubAndLog(address ?? "");
    const fixedHex = randomBytes(16);
    using hub = await env.open(
      "reconcile",
      initial,
      // Alice's number, her salt, then the same number again for Bob.
      riggedRandom([fixedHex, randomBytes(16), fixedHex]),
    );
    // Same person concurrently
    const [a1, a2] = await Promise.all([
      hub.ensureTopicPerson(ALICE_PRINCIPAL),
      hub.ensureTopicPerson(ALICE_PRINCIPAL),
    ]);
    expect(a1.ok && a2.ok).toBe(true);
    if (!a1.ok || !a2.ok) throw new Error("ensure failed");
    assertValidTopicPersonNumber(a1.personNumber);
    expect(a2.personNumber).toBe(a1.personNumber);

    // Two people concurrently (with RNG rigged to collide on Bob's first draw!)
    const [a3, b1] = await Promise.all([
      hub.ensureTopicPerson(ALICE_PRINCIPAL),
      hub.ensureTopicPerson(BOB_PRINCIPAL),
    ]);
    expect(a3.ok && b1.ok).toBe(true);
    if (!a3.ok || !b1.ok) throw new Error("ensure failed");
    expect(a3.personNumber).toBe(a1.personNumber);
    assertValidTopicPersonNumber(b1.personNumber);
    expect(b1.personNumber).not.toBe(a1.personNumber);

    const rows = await env.hubDb.owner<{ entity: string }[]>`
      SELECT entity FROM event_record WHERE p='directory' AND family='topic-person'`;
    expect(rows).toHaveLength(0);
    await hub.stop();
  },
  60_000,
);

test("schema-driven check reads migrations without a hand list and fails when a new recorded topic column names a person another way", async () => {
  // 1. Live SQLite schema passes audit with zero violations.
  using lite = new Database(":memory:");
  migrateHub(lite);
  const liveSqliteColumns = (table: string) =>
    lite
      .query<{ name: string }, [string]>(
        "SELECT name FROM pragma_table_info(?) ORDER BY cid",
      )
      .all(table)
      .map((r) => r.name);
  expect(
    auditTopicPersonSchema(
      migrations.slice(BEFORE_TOPICS),
      RECORDED_TABLES,
      liveSqliteColumns,
    ),
  ).toEqual([]);

  // 2. Live PostgreSQL schema passes audit with zero violations.
  if (address) {
    await using pgDb = await disposableDatabase(address, "storage", [], "C");
    await migratePostgresHub(pgDb.owner);
    const pgCols = new Map<string, string[]>();
    const rows = await pgDb.owner<
      { table_name: string; column_name: string }[]
    >`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema()
      ORDER BY table_name, ordinal_position`;
    for (const row of rows) {
      const list = pgCols.get(row.table_name) ?? [];
      list.push(row.column_name);
      pgCols.set(row.table_name, list);
    }
    expect(
      auditTopicPersonSchema(
        migrations.slice(BEFORE_TOPICS),
        RECORDED_TABLES,
        (table) => pgCols.get(table) ?? [],
      ),
    ).toEqual([]);
  }

  // 3. All 16 reader cases + strict parser cases.
  const baseSteps = migrations.slice(BEFORE_TOPICS);
  assertStrictTopicSchemaCases();

  // 4. A new /*P*/ column added by a future migration is automatically guarded
  //    by rowCodec with zero change to any hand-maintained list.
  const step15 = "ALTER TABLE topic ADD COLUMN invited_by TEXT /*P*/;";
  const stepDir = mkdtempSync(join(tmpdir(), "jig-topic-step15-"));
  try {
    const stepDbPath = join(stepDir, "hub.sqlite");
    provision({ databasePath: stepDbPath, instance });
    using safeLite = new Database(stepDbPath, {
      readwrite: true,
      strict: true,
      safeIntegers: true,
    });
    safeLite.exec("PRAGMA foreign_keys = ON");
    safeLite.exec(step15);
    const customCodec = recoveryRows(safeLite, [...baseSteps, step15]);
    const capture = customCodec.capture();
    safeLite.run("BEGIN IMMEDIATE");
    try {
      const take = capture("work");
      safeLite.run(
        `INSERT INTO topic VALUES ('work','t-new','active','off',1,1,0,0,1,'sha256:t',100,NULL,?)`,
        [ALICE_PRINCIPAL],
      );
      expect(() => take()).toThrow();
    } finally {
      safeLite.run("ROLLBACK");
    }
    safeLite.run("BEGIN IMMEDIATE");
    try {
      const take = capture("work");
      safeLite.run(
        `INSERT INTO topic VALUES ('work','t-new','active','off',1,1,0,0,1,'sha256:t',100,NULL,?)`,
        [generateTopicPersonId(randomBytes)],
      );
      expect(take().byteLength).toBeGreaterThan(0);
    } finally {
      safeLite.run("ROLLBACK");
    }
  } finally {
    rmSync(stepDir, { recursive: true, force: true });
  }
});

test("all 12 topic viewer readers stay on SQLite indexes and return identical absent and hidden replies on SQLite", () =>
  runTopicViewerReadersSqlite());

test.skipIf(!address)(
  "all 12 topic viewer readers return identical absent and hidden replies on PostgreSQL",
  () => runTopicViewerReadersPostgres(address ?? ""),
  30_000,
);

test("no operation, route, binding or tool offers topics and ADR-0039 records the #5666 question rules", () => {
  const topicPattern = /topic|decision|task|shelf/i;
  for (const canary of [
    "topics.list",
    "/topics",
    "askTopic",
    "topic_create",
    "decision",
    "task",
    "shelf",
  ]) {
    expect(topicPattern.test(canary), `pattern must catch ${canary}`).toBe(
      true,
    );
  }
  for (const listener of ["host", "feed", "auth", "webhooks"] as const) {
    for (const { path, route } of mountedRoutes(listener)) {
      expect(topicPattern.test(path), path).toBe(false);
      expect(topicPattern.test(route.name), route.name).toBe(false);
      if ("tool" in route && route.tool) {
        expect(topicPattern.test(route.tool), route.tool).toBe(false);
      }
    }
  }
  for (const binding of [admin, browser, cli, host, integration, mcp]) {
    for (const route of Object.values(binding.routes)) {
      expect(topicPattern.test(route.name), route.name).toBe(false);
      for (const ep of route.endpoints) {
        expect(topicPattern.test(ep.path), ep.path).toBe(false);
        if (ep.mcpTool) {
          expect(topicPattern.test(ep.mcpTool), ep.mcpTool).toBe(false);
        }
      }
    }
  }
  const registry = JSON.parse(
    readFileSync(
      join(root, "design/hub-protocol/schemas/registry.json"),
      "utf8",
    ),
  ) as { operations: readonly { opId: string; kind: string; name?: string }[] };
  expect(registry.operations.length).toBeGreaterThan(20);
  for (const op of registry.operations) {
    expect(topicPattern.test(op.opId), op.opId).toBe(false);
    expect(topicPattern.test(op.kind), `${op.opId} ${op.kind}`).toBe(false);
    if (op.name) {
      expect(topicPattern.test(op.name), `${op.opId} ${op.name}`).toBe(false);
    }
  }

  // #5649's last open point: ADR-0039 and design status reflect #5666.
  const adr = readFileSync(
    join(
      root,
      "docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md",
    ),
    "utf8",
  );
  expect(adr).not.toContain("Nothing in this record is built yet.");
  expect(adr).toContain("#5666");
  expect(adr).not.toContain(
    "**Which kinds of question may be ordinary.** The design does not name them.",
  );
  const designDoc = readFileSync(
    join(root, "design/topics-and-decisions.md"),
    "utf8",
  );
  expect(designDoc).not.toContain("Nothing here is built");
  expect(designDoc).toContain("#5666");
  const planDoc = readFileSync(join(root, "design/plan.md"), "utf8");
  expect(planDoc).not.toContain(
    "The [schema](topics-and-decisions-schema.md) is\nstep 14 of the Hub's database. Nothing is built.",
  );
});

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

test("person numbers use CSPRNG randomness (not sequential / first-free) on SQLite", () =>
  runRandomnessGuardSqlite());

test.skipIf(!address)(
  "person numbers use CSPRNG randomness (not sequential / first-free) on PostgreSQL",
  () => runRandomnessGuardPostgres(address ?? ""),
  30_000,
);

test("a doubled joining entry for the same person is refused on SQLite", () =>
  runDoubledEntryRefusedSqlite());

test.skipIf(!address)(
  "a doubled joining entry for the same person is refused on PostgreSQL",
  () => runDoubledEntryRefusedPostgres(address ?? ""),
  30_000,
);

test("one damaged joining entry concerns only its person and grants nobody access on SQLite", () =>
  runDamagedEntryIsolationSqlite());

test.skipIf(!address)(
  "one damaged joining entry concerns only its person and grants nobody access on PostgreSQL",
  () => runDamagedEntryIsolationPostgres(address ?? ""),
  60_000,
);

test("first lookup after a start reads all joining entries and purge state in one go on SQLite", () =>
  runSinglePassHydrateSqlite());

test.skipIf(!address)(
  "first lookup after a start reads all joining entries and purge state in one go on PostgreSQL",
  () => runSinglePassHydratePostgres(address ?? ""),
  30_000,
);

test("an unreadable or late joining-entry store refuses and binds nothing on SQLite", () =>
  runUnreadableStoreBindsNothingSqlite());

test.skipIf(!address)(
  "an unreadable or late joining-entry store refuses and binds nothing on PostgreSQL",
  () => runUnreadableStoreBindsNothingPostgres(address ?? ""),
  30_000,
);

test("a damaged joining entry blocks new numbers and unbound lookups until repaired or removed on SQLite", () =>
  runDamagedEntryRecoverySqlite());

test.skipIf(!address)(
  "a damaged joining entry blocks new numbers and unbound lookups until repaired or removed on PostgreSQL",
  () => runDamagedEntryRecoveryPostgres(address ?? ""),
  60_000,
);
