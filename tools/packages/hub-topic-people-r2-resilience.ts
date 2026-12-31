// Round-2 test cases for #5702 (part 2): per-person damage isolation,
// single-pass hydrate read counting, and unreadable/late entry-store refusal.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryFence,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  adoptRehearsalCopy,
  openSqliteRecoveryLog,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import {
  connect,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { openPostgresStorage } from "../../packages/hub/src/storage/postgres/connection.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/recovered.ts";
import { topicPersonOperations } from "../../packages/hub/src/storage/topic-people.ts";
import { RECORDED_TABLES } from "../../packages/hub/src/storage/row-changes.ts";
import {
  BEFORE_TOPICS,
  migrations,
} from "../../packages/hub/src/storage/schema.ts";
import {
  auditTopicPersonSchema,
  generateTopicPersonId,
  generateTopicSessionId,
  topicPersonGuardFromMigrations,
  topicPersonObject,
} from "../../packages/hub/src/storage/topic-person-schema.ts";
import { topicViewerReads } from "../../packages/hub/src/storage/topics-reads.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import {
  ALICE_PRINCIPAL,
  postgresHubAndLog,
  testWriteTopicRowsPostgres,
  testWriteTopicRowsSqlite,
} from "./hub-topic-people-fixture.ts";
import {
  createSqliteEnv,
  deleteSqliteEvidenceRow,
  ensureOne,
  makeEvidenceRowBytes,
  openPgReconcile,
  openPgWithLog,
  openSqliteAt,
} from "./hub-topic-people-r2-cases.ts";

type DamageKind = "bytes" | "json" | "doubled" | "malformed-key" | "gone";

// ── Point 4: per-person damage isolation ────────────────────────────────────

export function expectDamagedRefusal(
  result: Awaited<ReturnType<RecoveredHubStorage["ensureTopicPerson"]>>,
  expectedFragment: string,
  removable = true,
): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe("damaged-joining-entry");
    if (result.code === "damaged-joining-entry") {
      expect(result.reason).toContain(expectedFragment);
      expect(result.reason).toContain("removeTopicPerson");
      if (removable) {
        expect(result.reason).toContain("loses");
      } else {
        expect(result.reason).toContain("cannot be removed");
      }
    }
  }
}

async function assertAffectedOutcome(
  hub: RecoveredHubStorage,
  kind: DamageKind,
  n0: string,
  dupNum?: string,
): Promise<void> {
  const p0 = await hub.findTopicPerson("front:dmg0:40example.com");
  const rev0 = await hub.findTopicPrincipal(n0);
  if (kind === "gone") {
    expect(p0).toEqual({ ok: true, value: undefined });
    expect(rev0).toEqual({ ok: true, value: undefined });
    return;
  }
  if (kind === "malformed-key") {
    // p0's own rev-1 entry is still intact, while the extra rev-2 row on n0
    // and the malformed topic-person: key count as damaged so no new person
    // can bind beside a corrupted key.
    expect(p0).toEqual({ ok: true, value: n0 });
    expect(rev0).toEqual({ ok: false, code: "invalid-anchor-evidence" });
    return;
  }
  const expectedCode =
    kind === "bytes" ? "payload-digest-mismatch" : "invalid-anchor-evidence";
  // A damaged entry cannot say whose it is, so lookup fails rather than
  // silently answering "none" to a person who still owns topics.
  expect(p0).toEqual({ ok: false, code: expectedCode });
  expect(rev0).toEqual({ ok: false, code: expectedCode });
  if (dupNum) {
    expect(await hub.findTopicPrincipal(dupNum)).toEqual({
      ok: false,
      code: "invalid-anchor-evidence",
    });
  }
  expectDamagedRefusal(
    await hub.ensureTopicPerson("front:dmg0:40example.com"),
    topicPersonObject(n0),
  );
}

async function assertDamageIsolated(
  hub: RecoveredHubStorage,
  kind: DamageKind,
  numbers: readonly string[],
  dupNum?: string,
): Promise<void> {
  const n0 = numbers[0];
  if (!n0) throw new HubFixtureError("missing person 0");
  for (let i = 1; i < numbers.length; i += 1) {
    const ni = numbers[i];
    if (!ni) throw new HubFixtureError(`missing person ${i}`);
    expect(
      await hub.findTopicPerson(`front:dmg${i}:40example.com`),
      `${kind}: p${i} unaffected`,
    ).toEqual({ ok: true, value: ni });
    expect(await hub.findTopicPrincipal(ni)).toEqual({
      ok: true,
      value: `front:dmg${i}:40example.com`,
    });
  }
  expect(await hub.ensureTopicPerson("front:dmg1:40example.com")).toEqual({
    ok: true,
    changed: false,
    personNumber: numbers[1] ?? "",
  });
  await assertAffectedOutcome(hub, kind, n0, dupNum);
  if (kind !== "gone") {
    // While any damaged joining entry (corrupted bytes/JSON, doubled entry,
    // malformed key or non-1 revision) lies in the store, nobody without a
    // verified number may look up as absent or receive a new number: a damaged
    // key or entry cannot name its owner, so binding beside it would silently
    // assign its owner a second number for good. Repair or remove it first.
    const expectedCode =
      kind === "bytes" ? "payload-digest-mismatch" : "invalid-anchor-evidence";
    expect(await hub.findTopicPerson("front:dmg88:40example.com")).toEqual({
      ok: false,
      code: expectedCode,
    });
    expectDamagedRefusal(
      await hub.ensureTopicPerson("front:dmg88:40example.com"),
      kind === "malformed-key"
        ? "topic-person:not-a-valid-person-number"
        : topicPersonObject(n0),
      kind !== "malformed-key",
    );
    return;
  }
  const fresh = await ensureOne(hub, "front:dmg88:40example.com");
  expect(fresh).not.toBe(n0);
}

function applySqliteDamage(
  logPath: string,
  kind: DamageKind,
  obj0: string,
): string | undefined {
  let dupNum: string | undefined;
  using d = new Database(logPath, { readwrite: true });
  if (kind === "bytes") {
    d.run("UPDATE recovery_evidence SET bytes=? WHERE object_id=?", [
      new Uint8Array([0]),
      obj0,
    ]);
  } else if (kind === "json") {
    const bad = new TextEncoder().encode("{}");
    d.run("UPDATE recovery_evidence SET bytes=?,digest=? WHERE object_id=?", [
      bad,
      digestBytes(bad),
      obj0,
    ]);
  } else if (kind === "doubled") {
    dupNum = generateTopicPersonId(randomBytes);
    const dup = makeEvidenceRowBytes(dupNum, "front:dmg0:40example.com");
    d.run("INSERT INTO recovery_evidence VALUES (?,?,1,?,?)", [
      instance.instanceId,
      dup.objectId,
      dup.digest,
      dup.bytes,
    ]);
  } else if (kind === "malformed-key") {
    const b = new TextEncoder().encode("not-json");
    d.run("INSERT INTO recovery_evidence VALUES (?,?,1,?,?)", [
      instance.instanceId,
      "topic-person:not-a-valid-person-number",
      digestBytes(b),
      b,
    ]);
    d.run("INSERT INTO recovery_evidence VALUES (?,?,2,?,?)", [
      instance.instanceId,
      obj0,
      digestBytes(b),
      b,
    ]);
  } else {
    d.run("DELETE FROM recovery_evidence WHERE object_id=?", [obj0]);
  }
  d.run("PRAGMA wal_checkpoint(TRUNCATE)");
  return dupNum;
}

export async function runDamagedEntryIsolationSqlite(): Promise<void> {
  for (const kind of [
    "bytes",
    "json",
    "doubled",
    "malformed-key",
    "gone",
  ] as const) {
    const env = createSqliteEnv(`jig-tp-dmg-${kind}-`);
    try {
      const first = await openSqliteAt(env.config, env.logPath);
      const numbers: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        numbers.push(await ensureOne(first.hub, `front:dmg${i}:40example.com`));
      }
      await first.close();
      const dupNum = applySqliteDamage(
        env.logPath,
        kind,
        topicPersonObject(numbers[0] ?? ""),
      );
      adoptRehearsalCopy(env.logPath);
      const second = await openSqliteAt(env.config, env.logPath, {
        now: 2_000,
      });
      try {
        await assertDamageIsolated(second.hub, kind, numbers, dupNum);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(env.dir, { recursive: true, force: true });
    }
  }
}

async function applyPostgresDamage(
  env: Awaited<ReturnType<typeof postgresHubAndLog>>,
  kind: DamageKind,
  obj0: string,
): Promise<string | undefined> {
  await env.recDb.tamper();
  if (kind === "bytes") {
    await env.recDb
      .owner`UPDATE public.recovery_evidence SET bytes=decode('00','hex') WHERE object_id=${obj0}`;
    return undefined;
  }
  if (kind === "json") {
    const bad = new TextEncoder().encode("{}");
    await env.recDb
      .owner`UPDATE public.recovery_evidence SET bytes=${bad},digest=${digestBytes(bad)} WHERE object_id=${obj0}`;
    return undefined;
  }
  if (kind === "doubled") {
    const dupNum = generateTopicPersonId(randomBytes);
    const dup = makeEvidenceRowBytes(dupNum, "front:dmg0:40example.com");
    await env.recDb
      .owner`INSERT INTO public.recovery_evidence VALUES (${instance.instanceId},${dup.objectId},1,${dup.digest},${dup.bytes})`;
    return dupNum;
  }
  if (kind === "malformed-key") {
    const b = new TextEncoder().encode("not-json");
    await env.recDb
      .owner`INSERT INTO public.recovery_evidence VALUES (${instance.instanceId},${"topic-person:not-a-valid-person-number"},1,${digestBytes(b)},${b})`;
    await env.recDb
      .owner`INSERT INTO public.recovery_evidence VALUES (${instance.instanceId},${obj0},2,${digestBytes(b)},${b})`;
    return undefined;
  }
  await env.recDb
    .owner`DELETE FROM public.recovery_evidence WHERE object_id=${obj0}`;
  return undefined;
}

async function runOneDamagedEntryIsolationPostgres(
  address: string,
  kind: DamageKind,
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  const numbers: string[] = [];
  {
    using hub = await openPgReconcile(env);
    for (let i = 0; i < 5; i += 1) {
      numbers.push(await ensureOne(hub, `front:dmg${i}:40example.com`));
    }
    await hub.stop();
  }
  const dupNum = await applyPostgresDamage(
    env,
    kind,
    topicPersonObject(numbers[0] ?? ""),
  );
  using hub = await openPgReconcile(env);
  await assertDamageIsolated(hub, kind, numbers, dupNum);
  await hub.stop();
}

export async function runDamagedEntryIsolationPostgres(
  address: string,
): Promise<void> {
  // Two at a time: each holds a log and a coordinator, 20 sessions together,
  // and the test server has 100 for the files that run beside this one too.
  await Promise.all([
    runOneDamagedEntryIsolationPostgres(address, "bytes"),
    runOneDamagedEntryIsolationPostgres(address, "json"),
  ]);
  await Promise.all([
    runOneDamagedEntryIsolationPostgres(address, "doubled"),
    runOneDamagedEntryIsolationPostgres(address, "malformed-key"),
  ]);
  await runOneDamagedEntryIsolationPostgres(address, "gone");
}

// ── Point 5: single-pass hydrate read counting ──────────────────────────────

function countingQueries(inner: Queries) {
  let reads = 0;
  const db: Queries = {
    all(query) {
      reads += 1;
      return inner.all(query);
    },
    run(query) {
      return inner.run(query);
    },
  };
  return { db, reads: () => reads };
}

function countingLog(inner: HostedRecoveryLog) {
  let singleReads = 0;
  let prefixReads = 0;
  const log: HostedRecoveryLog = {
    ...inner,
    readEvidence(expected, key) {
      singleReads += 1;
      return inner.readEvidence(expected, key);
    },
    readEvidencePrefix(expected, prefix) {
      prefixReads += 1;
      return inner.readEvidencePrefix(expected, prefix);
    },
  };
  return {
    log,
    counts: () => ({
      singleReads,
      prefixReads,
      total: singleReads + prefixReads,
    }),
  };
}

async function assertFiftyLookupsOneRead(
  hub: RecoveredHubStorage,
  counted: ReturnType<typeof countingLog>,
  prefix: string,
  numbers: readonly string[],
): Promise<void> {
  expect(counted.counts().total).toBe(0);
  expect(await hub.findTopicPerson(`front:${prefix}0:40example.com`)).toEqual({
    ok: true,
    value: undefined,
  });
  expect(counted.counts()).toEqual({
    singleReads: 0,
    prefixReads: 1,
    total: 1,
  });
  for (let i = 1; i < numbers.length; i += 1) {
    expect(
      await hub.findTopicPerson(`front:${prefix}${i}:40example.com`),
    ).toEqual({ ok: true, value: numbers[i] });
  }
  expect(counted.counts()).toEqual({
    singleReads: 0,
    prefixReads: 1,
    total: 1,
  });
}

async function assertHydrateDbReadsBounded(
  db: Queries,
  rawLog: HostedRecoveryLog,
  fence: RecoveryFence,
  principal: string,
  expectedNum: string,
): Promise<void> {
  const countedLog = countingLog(rawLog);
  const countedDb = countingQueries(db);
  const ops = topicPersonOperations(
    countedDb.db,
    countedLog.log,
    fence,
    async () => ({ ok: false, code: "recovery-paused" }),
    async () => ({ ok: false, code: "recovery-paused" }),
    () => true,
  );
  expect(await ops.findTopicPerson(principal)).toEqual({
    ok: true,
    value: expectedNum,
  });
  expect(countedLog.counts()).toEqual({
    singleReads: 0,
    prefixReads: 1,
    total: 1,
  });
  expect(countedDb.reads()).toBeLessThanOrEqual(2);
}

export async function runSinglePassHydrateSqlite(): Promise<void> {
  const env = createSqliteEnv("jig-tp-hydrate-reads-");
  try {
    const first = await openSqliteAt(env.config, env.logPath);
    const numbers: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      numbers.push(await ensureOne(first.hub, `front:hyd${i}:40example.com`));
    }
    expect((await first.hub.removeTopicPerson(numbers[0] ?? "")).ok).toBe(true);
    await first.close();

    let countedRef: ReturnType<typeof countingLog> | undefined;
    const second = await openSqliteAt(env.config, env.logPath, {
      now: 2_000,
      wrap: (raw) => {
        countedRef = countingLog(raw);
        return countedRef.log;
      },
    });
    const activeFence = second.hub.fence;
    try {
      if (!countedRef) throw new HubFixtureError("missing counting wrapper");
      await assertFiftyLookupsOneRead(second.hub, countedRef, "hyd", numbers);
    } finally {
      await second.close();
    }

    using rawLog = openSqliteRecoveryLog(env.logPath);
    const { sqlite, db } = connect(env.config);
    try {
      await assertHydrateDbReadsBounded(
        db,
        rawLog,
        activeFence,
        "front:hyd1:40example.com",
        numbers[1] ?? "",
      );
    } finally {
      sqlite.close();
    }
  } finally {
    rmSync(env.dir, { recursive: true, force: true });
  }
}

export async function runSinglePassHydratePostgres(
  address: string,
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  const numbers: string[] = [];
  {
    using hub = await openPgReconcile(env);
    for (let i = 0; i < 50; i += 1) {
      numbers.push(await ensureOne(hub, `front:pghyd${i}:40example.com`));
    }
    expect((await hub.removeTopicPerson(numbers[0] ?? "")).ok).toBe(true);
    await hub.stop();
  }
  const counted = countingLog(env.log);
  using hub = await openPgWithLog(env, counted.log, 2_000);
  const activeFence = hub.fence;
  await assertFiftyLookupsOneRead(hub, counted, "pghyd", numbers);
  await hub.stop();

  using conn = await openPostgresStorage({
    url: env.hubDb.url.href,
    instance,
    timeoutMs: 5_000,
  });
  await assertHydrateDbReadsBounded(
    conn.db,
    env.log,
    activeFence,
    "front:pghyd1:40example.com",
    numbers[1] ?? "",
  );
}

// ── Order 1a: unreadable / late joining-entry store refuses & binds nothing ─

function makeFlakyLog(inner: HostedRecoveryLog) {
  let storeCalls = 0;
  let failReads = true;
  const log: HostedRecoveryLog = {
    ...inner,
    async readEvidencePrefix(expected, prefix) {
      if (failReads) return { ok: false as const, code: "unavailable" };
      return inner.readEvidencePrefix(expected, prefix);
    },
    async storeEvidence(expected, evidence) {
      storeCalls += 1;
      return inner.storeEvidence(expected, evidence);
    },
  };
  return {
    log,
    storeCalls: () => storeCalls,
    allowReads: () => {
      failReads = false;
    },
  };
}

function makeLateLog(inner: HostedRecoveryLog) {
  let storeCalls = 0;
  let releaseRead!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const log: HostedRecoveryLog = {
    ...inner,
    async readEvidencePrefix(expected, prefix) {
      readStarted();
      await gate;
      return inner.readEvidencePrefix(expected, prefix);
    },
    async storeEvidence(expected, evidence) {
      storeCalls += 1;
      return inner.storeEvidence(expected, evidence);
    },
  };
  return {
    log,
    started,
    release: () => releaseRead(),
    storeCalls: () => storeCalls,
  };
}

/** One read that never ends: it and those who waited behind it are refused
 * after one limit, nothing is bound, and the next look-up reads again. */
async function assertHungReadEnds(
  db: Queries,
  inner: HostedRecoveryLog,
  fence: RecoveryFence,
  aliceNum: string,
): Promise<void> {
  let reads = 0;
  let stored = 0;
  const hung =
    Promise.withResolvers<
      Awaited<ReturnType<HostedRecoveryLog["readEvidencePrefix"]>>
    >();
  const log: HostedRecoveryLog = {
    ...inner,
    readEvidencePrefix(expected, prefix) {
      reads += 1;
      return reads === 1
        ? hung.promise
        : inner.readEvidencePrefix(expected, prefix);
    },
  };
  const ops = topicPersonOperations(
    db,
    log,
    fence,
    async () => {
      stored += 1;
      return { ok: false, code: "recovery-paused" };
    },
    async () => ({ ok: false, code: "recovery-paused" }),
    () => true,
    undefined,
    300,
  );
  const answers = await Promise.race([
    Promise.all([
      ops.findTopicPerson(ALICE_PRINCIPAL),
      ops.ensureTopicPerson("front:hung:40example.com"),
      ops.findTopicPrincipal(aliceNum),
    ]),
    Bun.sleep(3_000).then(() => "still waiting"),
  ]);
  expect(answers).toEqual([
    { ok: false, code: "unavailable" },
    { ok: false, code: "recovery-paused" },
    { ok: false, code: "unavailable" },
  ]);
  expect({ reads, stored }).toEqual({ reads: 1, stored: 0 });
  expect(await ops.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
    ok: true,
    value: aliceNum,
  });
  // What the first read brings now is dropped.
  hung.resolve({ ok: true, value: [] });
  await Bun.sleep(0);
  expect(await ops.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
    ok: true,
    value: aliceNum,
  });
  expect({ reads, stored }).toEqual({ reads: 2, stored: 0 });
}

/** A number whose entry is lost can still be erased while topics hold it. */
async function assertLostNumberRemovable(
  hub: RecoveredHubStorage,
  lost: string,
): Promise<void> {
  expect(
    await hub.removeTopicPerson(generateTopicPersonId(randomBytes)),
  ).toEqual({ ok: false, code: "not-found" });
  expect(await hub.removeTopicPerson(lost)).toEqual({
    ok: true,
    changed: true,
  });
}

async function assertFlakyThenReadable(
  hub: RecoveredHubStorage,
  flaky: ReturnType<typeof makeFlakyLog>,
  aliceNum: string,
): Promise<void> {
  expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
    ok: false,
    code: "unavailable",
  });
  expect(await hub.ensureTopicPerson(ALICE_PRINCIPAL)).toEqual({
    ok: false,
    code: "recovery-paused",
  });
  expect(flaky.storeCalls()).toBe(0);
  flaky.allowReads();
  expect(await hub.ensureTopicPerson(ALICE_PRINCIPAL)).toEqual({
    ok: true,
    changed: false,
    personNumber: aliceNum,
  });
  expect(flaky.storeCalls()).toBe(0);
}

async function assertLateStoreRefuses(
  hub: RecoveredHubStorage,
  late: ReturnType<typeof makeLateLog>,
): Promise<void> {
  const pending = hub.ensureTopicPerson(ALICE_PRINCIPAL);
  await late.started;
  await hub.stop();
  late.release();
  expect(await pending).toEqual({ ok: false, code: "recovery-paused" });
  expect(late.storeCalls()).toBe(0);
}

export async function runUnreadableStoreBindsNothingSqlite(): Promise<void> {
  const env = createSqliteEnv("jig-tp-unreadable-sqlite-");
  try {
    const first = await openSqliteAt(env.config, env.logPath);
    const aliceNum = await ensureOne(first.hub, ALICE_PRINCIPAL);
    const fence = first.hub.fence;
    await first.close();
    {
      using log = openSqliteRecoveryLog(env.logPath);
      const { sqlite, db } = connect(env.config);
      try {
        await testWriteTopicRowsSqlite(
          sqlite,
          db,
          log,
          fence,
          aliceNum,
          generateTopicSessionId(randomBytes),
        );
        await assertHungReadEnds(db, log, fence, aliceNum);
      } finally {
        sqlite.close();
      }
    }

    let flaky!: ReturnType<typeof makeFlakyLog>;
    const second = await openSqliteAt(env.config, env.logPath, {
      now: 2_000,
      wrap: (raw) => {
        flaky = makeFlakyLog(raw);
        return flaky.log;
      },
    });
    try {
      await assertFlakyThenReadable(second.hub, flaky, aliceNum);
    } finally {
      await second.close();
    }

    let late!: ReturnType<typeof makeLateLog>;
    const third = await openSqliteAt(env.config, env.logPath, {
      now: 3_000,
      wrap: (raw) => {
        late = makeLateLog(raw);
        return late.log;
      },
    });
    try {
      await assertLateStoreRefuses(third.hub, late);
    } finally {
      await third.close();
    }

    deleteSqliteEvidenceRow(env.logPath, aliceNum);
    adoptRehearsalCopy(env.logPath);
    const fourth = await openSqliteAt(env.config, env.logPath, { now: 4_000 });
    try {
      expect(await ensureOne(fourth.hub, ALICE_PRINCIPAL)).not.toBe(aliceNum);
      await assertLostNumberRemovable(fourth.hub, aliceNum);
      const { sqlite, db } = connect(env.config);
      try {
        const reads = topicViewerReads(db, (p) =>
          fourth.hub.findTopicPerson(p),
        );
        expect(await reads.topicPageAsks(ALICE_PRINCIPAL, "t-1")).toEqual({
          ok: true,
          value: [],
        });
      } finally {
        sqlite.close();
      }
    } finally {
      await fourth.close();
    }
  } finally {
    rmSync(env.dir, { recursive: true, force: true });
  }
}

export async function writePostgresTopicRowsFor(
  env: Awaited<ReturnType<typeof postgresHubAndLog>>,
  fence: RecoveryFence,
  personNumber: string,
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
    personNumber,
    generateTopicSessionId(randomBytes),
  );
}

export async function runUnreadableStoreBindsNothingPostgres(
  address: string,
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  let aliceNum: string;
  let fence: RecoveryFence;
  {
    using hub = await openPgReconcile(env);
    aliceNum = await ensureOne(hub, ALICE_PRINCIPAL);
    fence = hub.fence;
    await hub.stop();
  }
  await writePostgresTopicRowsFor(env, fence, aliceNum);
  {
    using conn = await openPostgresStorage({
      url: env.hubDb.url.href,
      instance,
      timeoutMs: 5_000,
    });
    await assertHungReadEnds(conn.db, env.log, fence, aliceNum);
  }
  {
    const flaky = makeFlakyLog(env.log);
    using hub = await openPgWithLog(env, flaky.log, 2_000);
    await assertFlakyThenReadable(hub, flaky, aliceNum);
    await hub.stop();
  }
  {
    const late = makeLateLog(env.log);
    using hub = await openPgWithLog(env, late.log, 3_000);
    await assertLateStoreRefuses(hub, late);
  }
  await env.recDb.tamper();
  await env.recDb
    .owner`DELETE FROM public.recovery_evidence WHERE object_id=${topicPersonObject(aliceNum)}`;
  using hub = await openPgReconcile(env);
  expect(await ensureOne(hub, ALICE_PRINCIPAL)).not.toBe(aliceNum);
  await assertLostNumberRemovable(hub, aliceNum);
  using conn = await openPostgresStorage({
    url: env.hubDb.url.href,
    instance,
    timeoutMs: 5_000,
  });
  const reads = topicViewerReads(conn.db, (p) => hub.findTopicPerson(p));
  expect(await reads.topicPageAsks(ALICE_PRINCIPAL, "t-1")).toEqual({
    ok: true,
    value: [],
  });
  await hub.stop();
}

// ── Point 3: 16 reader schema cases + strict parser ─────────────────────────

export function assertStrictTopicSchemaCases(): void {
  const baseSteps = migrations.slice(BEFORE_TOPICS);
  const withTables = (...extra: string[]) => [...RECORDED_TABLES, ...extra];
  const mustCatch: readonly (readonly [string, string, readonly string[]])[] = [
    [
      "answered_by",
      "ALTER TABLE ask ADD COLUMN answered_by TEXT;",
      withTables(),
    ],
    ["delegate", "ALTER TABLE ask ADD COLUMN delegate TEXT;", withTables()],
    [
      "assigned_to",
      "ALTER TABLE ask ADD COLUMN assigned_to TEXT;",
      withTables(),
    ],
    ["invitee", "ALTER TABLE topic ADD COLUMN invitee TEXT;", withTables()],
    ["who", "ALTER TABLE topic ADD COLUMN who TEXT;", withTables()],
    [
      "account_id",
      "ALTER TABLE topic ADD COLUMN account_id TEXT;",
      withTables(),
    ],
    ["mentions", "ALTER TABLE topic ADD COLUMN mentions TEXT;", withTables()],
    [
      "recorded topic_mute",
      "CREATE TABLE topic_mute (p TEXT NOT NULL, viewer TEXT NOT NULL, PRIMARY KEY(p,viewer));",
      withTables("topic_mute"),
    ],
    [
      "schema prefix main.topic_mute",
      "CREATE TABLE main.topic_mute (p TEXT NOT NULL, viewer TEXT NOT NULL, PRIMARY KEY(p,viewer));",
      withTables("topic_mute"),
    ],
    [
      "WITHOUT ROWID",
      "CREATE TABLE topic_mute (p TEXT NOT NULL, viewer TEXT NOT NULL, PRIMARY KEY(p,viewer)) WITHOUT ROWID;",
      withTables("topic_mute"),
    ],
    [
      "STRICT",
      "CREATE TABLE topic_mute (p TEXT NOT NULL, viewer TEXT NOT NULL, PRIMARY KEY(p,viewer)) STRICT;",
      withTables("topic_mute"),
    ],
    [
      "RENAME COLUMN",
      "ALTER TABLE topic RENAME COLUMN chat TO viewer;",
      withTables(),
    ],
    [
      "JSON column",
      'ALTER TABLE topic ADD COLUMN details TEXT; -- {"owner":"alice"}',
      withTables(),
    ],
    [
      "older recorded table offer.owner",
      "ALTER TABLE offer ADD COLUMN owner TEXT;",
      withTables(),
    ],
    [
      "marked, no type",
      "ALTER TABLE topic ADD COLUMN invited_by /*P*/;",
      withTables(),
    ],
    [
      "/*P*/ non-null default",
      "ALTER TABLE topic ADD COLUMN created_by TEXT NOT NULL DEFAULT 'front:admin' /*P*/;",
      withTables(),
    ],
    [
      "/*P*/ foreign key to non-topic table",
      "ALTER TABLE topic ADD COLUMN created_by TEXT /*P*/ REFERENCES credential(credential_id);",
      withTables(),
    ],
    [
      "unrecognized DDL",
      "CREATE VIEW topic_view AS SELECT * FROM topic;",
      withTables(),
    ],
    [
      "bogus CREATE TABLE option",
      "CREATE TABLE topic_mute (p TEXT NOT NULL, viewer TEXT NOT NULL /*P*/) BOGUS;",
      withTables("topic_mute"),
    ],
    [
      "CREATE TABLE IF NOT EXISTS over a recorded table",
      "CREATE TABLE IF NOT EXISTS topic_member (p TEXT);",
      withTables(),
    ],
    [
      "a second CREATE TABLE in other letters",
      'CREATE TABLE "Topic_Member" (p TEXT);',
      withTables(),
    ],
    [
      "ALTER TABLE RENAME TO",
      "ALTER TABLE topic RENAME TO topic_v2;",
      withTables(),
    ],
  ];
  for (const [label, stepSql, recorded] of mustCatch) {
    expect(
      auditTopicPersonSchema([...baseSteps, stepSql], recorded).length,
      `expected failure for ${label}`,
    ).toBeGreaterThan(0);
  }
  const msg = auditTopicPersonSchema(
    [...baseSteps, "ALTER TABLE ask ADD COLUMN delegate TEXT;"],
    RECORDED_TABLES,
  )[0];
  expect(msg).toContain("/*P*/");
  expect(msg).toContain("NON_PERSON_TOPIC_COLUMNS");
  // Case 9 of reader's 16: unrecorded table does not enter the log.
  expect(
    auditTopicPersonSchema(
      [
        ...baseSteps,
        "CREATE TABLE topic_mute (p TEXT NOT NULL, viewer TEXT NOT NULL, PRIMARY KEY(p,viewer));",
      ],
      RECORDED_TABLES,
    ),
  ).toEqual([]);
  const strictGuard = topicPersonGuardFromMigrations(
    [
      ...baseSteps,
      "CREATE TABLE topic_mute (p TEXT NOT NULL, viewer TEXT NOT NULL /*P*/, PRIMARY KEY(p,viewer)) WITHOUT ROWID, STRICT;",
    ],
    withTables("topic_mute"),
  );
  expect(strictGuard.get("topic_mute")?.get("viewer")).toBe("person");
  expect(() =>
    topicPersonGuardFromMigrations(
      [...baseSteps, "CREATE VIEW topic_view AS SELECT * FROM topic;"],
      RECORDED_TABLES,
    ),
  ).toThrow();
  expect(() =>
    topicPersonGuardFromMigrations(
      [...baseSteps, "CREATE TABLE IF NOT EXISTS topic_member (p TEXT);"],
      RECORDED_TABLES,
    ),
  ).toThrow("second time");
  for (const honestSql of [
    "UPDATE topic SET chat='off' WHERE chat='';",
    "DROP INDEX topic_state;",
  ]) {
    const [err] = auditTopicPersonSchema(
      [...baseSteps, honestSql],
      RECORDED_TABLES,
    );
    expect(err).toContain("unrecognized DDL statement");
    expect(err).toContain("packages/hub/src/storage/topic-person-schema.ts");
    expect(err).toContain("parseTopicSchema");
  }
}
