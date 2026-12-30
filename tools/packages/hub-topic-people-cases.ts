import { expect } from "bun:test";
import { HubFixtureError } from "./hub-server-data.ts";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm/sql";
import type { RecoveryFence } from "../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import { writeBackup } from "../../packages/hub/src/storage/backup.ts";
import { connect } from "../../packages/hub/src/storage/connection.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { openPostgresStorage } from "../../packages/hub/src/storage/postgres/connection.ts";
import {
  postgresRecoveryRows,
  RECORDING,
} from "../../packages/hub/src/storage/postgres/row-changes.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import { rehearseRecovery } from "../../packages/hub/src/storage/rehearsal.ts";
import { recoveryRows } from "../../packages/hub/src/storage/row-changes.ts";
import {
  generateTopicSessionId,
  isTopicPersonId,
  topicPersonObject,
} from "../../packages/hub/src/storage/topic-person-schema.ts";
import { topicViewerReads } from "../../packages/hub/src/storage/topics-reads.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import {
  initial,
  recoveryFixture,
} from "../design/hub-storage-recovery-fixture.ts";
import {
  ALICE_PRINCIPAL,
  allLogEntryTexts,
  assertNoIdentifierInTexts,
  assertValidTopicPersonNumber,
  BOB_PRINCIPAL,
  OIDC_PRINCIPAL,
  GITHUB_PRINCIPAL,
  openSqliteHub,
  PERSON_IDENTIFIERS,
  postgresHubAndLog,
  riggedRandom,
  testWriteTopicRowsPostgres,
  testWriteTopicRowsSqlite,
} from "./hub-topic-people-fixture.ts";

async function expectEnsuredPerson(
  hub: {
    ensureTopicPerson: (
      p: string,
    ) => Promise<
      | { ok: true; changed: boolean; personNumber: string }
      | { ok: false; code: string }
    >;
  },
  principal: string,
): Promise<string> {
  const ensured = await hub.ensureTopicPerson(principal);
  expect(ensured.ok).toBe(true);
  if (!ensured.ok) throw new HubFixtureError(ensured.code);
  assertValidTopicPersonNumber(ensured.personNumber);
  return ensured.personNumber;
}

async function expectRecoveredSqlite(
  config: Parameters<typeof recoverHubStorage>[0],
  options: Parameters<typeof recoverHubStorage>[1],
) {
  const opened = await recoverHubStorage(config, options);
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new HubFixtureError(opened.code);
  return opened.value;
}

async function assertAliceWaitingAsks(
  db: Parameters<typeof topicViewerReads>[0],
  findTopicPerson: Parameters<typeof topicViewerReads>[1],
  expectedIds: readonly string[],
) {
  const viewerReads = topicViewerReads(db, findTopicPerson);
  const waiting = await viewerReads.waitingTopicAsks(ALICE_PRINCIPAL);
  expect(waiting.ok).toBe(true);
  if (waiting.ok)
    expect(waiting.value.map((r) => r.askId)).toEqual([...expectedIds]);
}

async function assertUnjoined(
  hub: {
    findTopicPerson: (p: string) => Promise<unknown>;
    findTopicPrincipal: (n: string) => Promise<unknown>;
  },
  principal: string,
  personNumber: string,
) {
  expect(await hub.findTopicPerson(principal)).toEqual({
    ok: true,
    value: undefined,
  });
  expect(await hub.findTopicPrincipal(personNumber)).toEqual({
    ok: true,
    value: undefined,
  });
}

async function assertAliceDeniedSqlite(
  config: Parameters<typeof connect>[0],
  findTopicPerson: Parameters<typeof topicViewerReads>[1],
) {
  const { sqlite, db } = connect(config);
  try {
    const viewerReads = topicViewerReads(db, findTopicPerson);
    expect(await viewerReads.topicPageAsks(ALICE_PRINCIPAL, "t-1")).toEqual({
      ok: true,
      value: [],
    });
    expect(
      await viewerReads.topicAskByNumber(ALICE_PRINCIPAL, "t-1", "decision", 1),
    ).toEqual({ ok: true, value: undefined });
  } finally {
    sqlite.close();
  }
}

export async function runWriteTopicRowsSqlite(): Promise<void> {
  using f = recoveryFixture();
  const aliceNum = await (async () => {
    using hub = await openSqliteHub(f);
    const ensured = {
      personNumber: await expectEnsuredPerson(hub, ALICE_PRINCIPAL),
    };
    const oidcEnsured = await hub.ensureTopicPerson(OIDC_PRINCIPAL);
    expect(oidcEnsured.ok).toBe(true);
    const ghEnsured = await hub.ensureTopicPerson(GITHUB_PRINCIPAL);
    expect(ghEnsured.ok).toBe(true);
    const fence = hub.fence;
    await hub.stop();

    const { sqlite, db } = connect(f.config);
    try {
      const sess = generateTopicSessionId(randomBytes);
      await testWriteTopicRowsSqlite(
        sqlite,
        db,
        f.anchor,
        fence,
        ensured.personNumber,
        sess,
      );
      const texts = await allLogEntryTexts(f.anchor, fence);
      expect(texts.length).toBeGreaterThanOrEqual(4);
      assertNoIdentifierInTexts(texts, PERSON_IDENTIFIERS);

      // Runtime guard in rowCodec must refuse any non-opaque identifier in
      // every /*P*/ column before it can enter the recovery log.
    } finally {
      sqlite.close();
    }
    const checkConn = connect(f.config);
    try {
      const sqlite = checkConn.sqlite;
      const codec = recoveryRows(sqlite);
      const capture = codec.capture();
      for (const bad of [
        ALICE_PRINCIPAL,
        OIDC_PRINCIPAL,
        GITHUB_PRINCIPAL,
        "service:bot",
        "alice@example.com",
        "u-owner",
      ]) {
        sqlite.run("BEGIN IMMEDIATE");
        try {
          const take = capture("work");
          sqlite.run(
            `INSERT INTO topic_member VALUES ('work',?,'t-1','member')`,
            [bad],
          );
          expect(() => take(), `must refuse ${bad}`).toThrow();
        } finally {
          sqlite.run("ROLLBACK");
        }
      }
      // Session columns marked /*P*/ must also refuse raw person identifiers.
      sqlite.run("BEGIN IMMEDIATE");
      try {
        const take = capture("work");
        sqlite.run(
          `INSERT INTO entry_comment VALUES ('work','cm-bad','t-1','a-1',1,?,?,0,1,'sha256:c2',1060,NULL)`,
          [ensured.personNumber, ALICE_PRINCIPAL],
        );
        expect(() => take()).toThrow();
      } finally {
        sqlite.run("ROLLBACK");
      }
    } finally {
      checkConn.sqlite.close();
    }
    return ensured.personNumber;
  })();

  expect(isTopicPersonId(aliceNum)).toBe(true);
}

export async function runWriteTopicRowsPostgres(
  address: string,
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  let aliceNum: string;
  let fence: RecoveryFence;
  {
    using hub = await env.open("reconcile", initial);
    aliceNum = await expectEnsuredPerson(hub, ALICE_PRINCIPAL);
    expect((await hub.ensureTopicPerson(OIDC_PRINCIPAL)).ok).toBe(true);
    expect((await hub.ensureTopicPerson(GITHUB_PRINCIPAL)).ok).toBe(true);
    fence = hub.fence;
    await hub.stop();
  }
  {
    using opened = await openPostgresStorage({
      url: env.hubDb.url.href,
      instance,
      timeoutMs: 5_000,
    });
    const sess = generateTopicSessionId(randomBytes);
    await testWriteTopicRowsPostgres(opened.db, env.log, fence, aliceNum, sess);
    const texts = await allLogEntryTexts(env.log, fence);
    expect(texts.length).toBeGreaterThanOrEqual(4);
    assertNoIdentifierInTexts(texts, PERSON_IDENTIFIERS);
  }
  {
    // Runtime guard on PostgreSQL must refuse raw person IDs too.
    using opened = await openPostgresStorage({
      url: env.hubDb.url.href,
      instance,
      timeoutMs: 5_000,
    });
    for (const text of RECORDING) opened.db.run(text);
    const codec = postgresRecoveryRows(opened.db);
    opened.db.run(sql`BEGIN`);
    try {
      const take = codec.capture("work");
      opened.db.run(
        sql`INSERT INTO topic_member VALUES ('work',${ALICE_PRINCIPAL},'t-1','member')`,
      );
      expect(() => take()).toThrow();
    } finally {
      opened.db.run(sql`ROLLBACK`);
    }
  }
}

export async function runRestoreTopicPeopleSqlite(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "jig-topic-people-restore-"));
  try {
    const dbPath = join(dir, "hub.sqlite");
    const logPath = join(dir, "recovery.sqlite");
    const copyPath = join(dir, "recovery-copy.sqlite");
    const preBackupPath = join(dir, "backup-before.sqlite");
    const postBackupPath = join(dir, "backup-after.sqlite");

    const config = { databasePath: dbPath, instance };
    provision(config);
    createSqliteRecoveryLog(logPath, instance.instanceId);
    createSqliteRecoveryCopy(logPath, copyPath);

    const openPair = () => ({
      log: openSqliteRecoveryLog(logPath, { copyPath }),
      coord: openSqliteRecoveryCoordinator(logPath, { copyPath }),
    });

    // 1. Take an OLDER backup BEFORE Alice ever gets a topic person number.
    {
      const { log, coord } = openPair();
      try {
        await writeBackup(config, preBackupPath, async (copy) => {
          const check = await rehearseRecovery(copy, {
            log,
            coordinator: coord,
            expectedFence: initial,
            reason: "restore",
          });
          if (!check.ok) throw new HubFixtureError(check.code);
        });
      } finally {
        log[Symbol.dispose]();
        coord[Symbol.dispose]();
      }
    }

    // 2. Assign Alice a number, write her topic rows, and take a second backup.
    let aliceNum: string;
    let fenceAfterWrite: RecoveryFence;
    {
      const { log, coord } = openPair();
      try {
        using hub = await expectRecoveredSqlite(config, {
          log,
          coordinator: coord,
          expectedFence: initial,
          reason: "reconcile",
          now: () => 1_000,
        });
        aliceNum = await expectEnsuredPerson(hub, ALICE_PRINCIPAL);
        fenceAfterWrite = hub.fence;
        await hub.stop();

        const { sqlite, db } = connect(config);
        try {
          await testWriteTopicRowsSqlite(
            sqlite,
            db,
            log,
            fenceAfterWrite,
            aliceNum,
            generateTopicSessionId(randomBytes),
          );
        } finally {
          sqlite.close();
        }
        await writeBackup(config, postBackupPath, async (copy) => {
          const check = await rehearseRecovery(copy, {
            log,
            coordinator: coord,
            expectedFence: fenceAfterWrite,
            reason: "restore",
          });
          if (!check.ok) throw new HubFixtureError(check.code);
        });
      } finally {
        log[Symbol.dispose]();
        coord[Symbol.dispose]();
      }
    }

    // 3. Ordinary restore from the OLDER backup (taken before Alice got N1) + log:
    //    Alice MUST keep N1 and still read her topic.
    const restoredOldPath = join(dir, "restored-old.sqlite");
    copyFileSync(preBackupPath, restoredOldPath);
    {
      const { log, coord } = openPair();
      try {
        using hub = await expectRecoveredSqlite(
          { databasePath: restoredOldPath, instance },
          {
            log,
            coordinator: coord,
            expectedFence: fenceAfterWrite,
            reason: "restore",
            now: () => 2_000,
          },
        );
        expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
          ok: true,
          value: aliceNum,
        });
        const ensuredAgain = await hub.ensureTopicPerson(ALICE_PRINCIPAL);
        expect(ensuredAgain).toMatchObject({
          ok: true,
          changed: false,
          personNumber: aliceNum,
        });
        const { sqlite, db } = connect({
          databasePath: restoredOldPath,
          instance,
        });
        try {
          await assertAliceWaitingAsks(db, hub.findTopicPerson, ["a-open"]);
        } finally {
          sqlite.close();
        }
        await hub.stop();
      } finally {
        log[Symbol.dispose]();
        coord[Symbol.dispose]();
      }
    }

    // 4. Rebuild log from synchronous copy (`copyPath`), then restore from log alone
    //    into a fresh empty database: Alice STILL keeps N1 and her topics!
    const rebuiltLogPath = join(dir, "rebuilt-log.sqlite");
    const rebuilt = await rebuildSqliteRecoveryLog(
      rebuiltLogPath,
      copyPath,
      instance.instanceId,
    );
    expect(rebuilt.ok).toBe(true);
    if (!rebuilt.ok) throw new HubFixtureError(rebuilt.code);

    const logOnlyPath = join(dir, "restored-log-only.sqlite");
    provision({ databasePath: logOnlyPath, instance });
    let fenceAfterLogOnly: RecoveryFence;
    {
      using log = openSqliteRecoveryLog(rebuiltLogPath, { copyPath });
      using coord = openSqliteRecoveryCoordinator(rebuiltLogPath, { copyPath });
      using hub = await expectRecoveredSqlite(
        { databasePath: logOnlyPath, instance },
        {
          log,
          coordinator: coord,
          expectedFence: rebuilt.value,
          reason: "restore",
          now: () => 3_000,
        },
      );
      expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
        ok: true,
        value: aliceNum,
      });
      // Now purge Alice's joining entry so the log carries a purge marker!
      expect(await hub.removeTopicPerson(aliceNum)).toMatchObject({
        ok: true,
        changed: true,
      });
      fenceAfterLogOnly = hub.fence;
      await hub.stop();
    }

    // 5. Restore from postBackupPath (which was taken BEFORE the purge!) +
    //    rebuiltLogPath (which carries the purge marker, so joining entry is gone):
    //    nobody gets access through N1, and rigged RNG NEVER reissues N1!
    const restoredNoJoinPath = join(dir, "restored-no-join.sqlite");
    copyFileSync(postBackupPath, restoredNoJoinPath);
    const aliceHex = Buffer.from(aliceNum.slice("person:".length), "hex");
    {
      using log = openSqliteRecoveryLog(rebuiltLogPath, { copyPath });
      using coord = openSqliteRecoveryCoordinator(rebuiltLogPath, { copyPath });
      using hub = await expectRecoveredSqlite(
        { databasePath: restoredNoJoinPath, instance },
        {
          log,
          coordinator: coord,
          expectedFence: fenceAfterLogOnly,
          reason: "restore",
          now: () => 4_000,
          random: riggedRandom([aliceHex, randomBytes(16)]),
        },
      );
      await assertUnjoined(hub, ALICE_PRINCIPAL, aliceNum);
      const { sqlite, db } = connect({
        databasePath: restoredNoJoinPath,
        instance,
      });
      try {
        const viewerReads = topicViewerReads(db, hub.findTopicPerson);
        expect(await viewerReads.waitingTopicAsks(ALICE_PRINCIPAL)).toEqual({
          ok: true,
          value: [],
        });
        expect(
          await viewerReads.countWaitingTopicAsks(ALICE_PRINCIPAL),
        ).toEqual({
          ok: true,
          value: 0,
        });
        expect(await viewerReads.topicPageAsks(ALICE_PRINCIPAL, "t-1")).toEqual(
          {
            ok: true,
            value: [],
          },
        );
        expect(
          await viewerReads.canOpenShelfVersion(ALICE_PRINCIPAL, "sh-1", 1),
        ).toEqual({ ok: true, value: undefined });

        // Even with RNG rigged to draw Alice's old number N1, Bob and Alice
        // MUST NEVER receive N1, and still get zero access to N1's topics.
        const bobAssigned = await hub.ensureTopicPerson(BOB_PRINCIPAL);
        expect(bobAssigned.ok).toBe(true);
        if (!bobAssigned.ok) throw new HubFixtureError(bobAssigned.code);
        expect(bobAssigned.personNumber).not.toBe(aliceNum);

        const aliceAgain = await hub.ensureTopicPerson(ALICE_PRINCIPAL);
        expect(aliceAgain.ok).toBe(true);
        if (!aliceAgain.ok) throw new HubFixtureError(aliceAgain.code);
        expect(aliceAgain.personNumber).not.toBe(aliceNum);
        expect(await viewerReads.topicPageAsks(ALICE_PRINCIPAL, "t-1")).toEqual(
          {
            ok: true,
            value: [],
          },
        );
      } finally {
        sqlite.close();
      }
      await hub.stop();
    }

    // 6. Also test restore when recovery_evidence is stripped directly without a
    //    purge marker, and when tampered to point to Mallory (must fail closed).
    {
      const fDbPath = join(dir, "tamper-hub.sqlite");
      const fLogPath = join(dir, "tamper-log.sqlite");
      const fConfig = { databasePath: fDbPath, instance };
      provision(fConfig);
      createSqliteRecoveryLog(fLogPath, instance.instanceId);
      let num: string;
      let fence1: RecoveryFence;
      {
        using log = openSqliteRecoveryLog(fLogPath);
        using coord = openSqliteRecoveryCoordinator(fLogPath);
        using hub = await expectRecoveredSqlite(fConfig, {
          log,
          coordinator: coord,
          expectedFence: initial,
          reason: "reconcile",
          now: () => 1_000,
        });
        const res = await hub.ensureTopicPerson(ALICE_PRINCIPAL);
        expect(res.ok).toBe(true);
        if (!res.ok) throw new HubFixtureError(res.code);
        assertValidTopicPersonNumber(res.personNumber);
        num = res.personNumber;
        fence1 = hub.fence;
        await hub.stop();
        const { sqlite, db } = connect(fConfig);
        try {
          await testWriteTopicRowsSqlite(
            sqlite,
            db,
            log,
            fence1,
            num,
            generateTopicSessionId(randomBytes),
          );
        } finally {
          sqlite.close();
        }
      }

      // Tamper evidence returned from the log: swap Alice -> Bob without changing
      // the event_record digest anchored in the recovery log -> must fail closed.
      let fence2: RecoveryFence;
      {
        using log = openSqliteRecoveryLog(fLogPath);
        using coord = openSqliteRecoveryCoordinator(fLogPath);
        const forgedBytes = new TextEncoder().encode(
          JSON.stringify({
            personNumber: num,
            principalId: BOB_PRINCIPAL,
            salt: "0".repeat(32),
            v: 1,
          }),
        );
        const tamperedLog = {
          ...log,
          readEvidencePrefix: async (
            expected: typeof fence1,
            prefix: string,
          ) => {
            const real = await log.readEvidencePrefix(expected, prefix);
            if (!real.ok) return real;
            return {
              ok: true as const,
              value: real.value.map((row) => ({ ...row, bytes: forgedBytes })),
            };
          },
        };
        using hub = await expectRecoveredSqlite(fConfig, {
          log: tamperedLog,
          coordinator: coord,
          expectedFence: fence1,
          reason: "reconcile",
          now: () => 2_000,
        });
        // A forged/damaged joining entry fails unbound lookups instead of
        // answering "none", and still grants neither Bob nor Alice access.
        expect(await hub.findTopicPerson(BOB_PRINCIPAL)).toEqual({
          ok: false,
          code: "payload-digest-mismatch",
        });
        expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
          ok: false,
          code: "payload-digest-mismatch",
        });
        expect(await hub.findTopicPrincipal(num)).toEqual({
          ok: false,
          code: "payload-digest-mismatch",
        });
        fence2 = hub.fence;
        await hub.stop();
      }

      // Restore without the joining entry (evidence absent even without a purge
      // marker): nobody gets access, and N1 is not free for anyone else. No
      // list holds N1 any more, so this rests on 128 fresh random bits and is
      // tried with the real random source, not with one rigged to repeat N1.
      {
        using log = openSqliteRecoveryLog(fLogPath);
        using coord = openSqliteRecoveryCoordinator(fLogPath);
        const strippedLog = {
          ...log,
          readEvidencePrefix: async () => ({ ok: true as const, value: [] }),
        };
        using hub = await expectRecoveredSqlite(fConfig, {
          log: strippedLog,
          coordinator: coord,
          expectedFence: fence2,
          reason: "restore",
          now: () => 3_000,
        });
        expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
          ok: true,
          value: undefined,
        });
        await assertAliceDeniedSqlite(fConfig, (principal) =>
          hub.findTopicPerson(principal),
        );
        const fresh = await hub.ensureTopicPerson(BOB_PRINCIPAL);
        expect(fresh.ok).toBe(true);
        if (fresh.ok) expect(fresh.personNumber).not.toBe(num);
        await hub.stop();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runRestoreTopicPeoplePostgres(
  address: string,
): Promise<void> {
  await using env = await postgresHubAndLog(address);
  let aliceNum: string;
  let fence1: RecoveryFence;
  {
    using hub = await env.open("reconcile", initial);
    aliceNum = await expectEnsuredPerson(hub, ALICE_PRINCIPAL);
    fence1 = hub.fence;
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
      fence1,
      aliceNum,
      generateTopicSessionId(randomBytes),
    );
  }

  // 1. Ordinary restore into a fresh empty PostgreSQL DB from PG recovery log
  //    (with sb|sync synchronous standby): Alice keeps N1 and her topics!
  await using restoredDb = await env.cloneEmptyHubDb();
  let fence2: RecoveryFence;
  {
    using hub = await env.open(
      "restore",
      fence1,
      undefined,
      restoredDb.url.href,
    );
    expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
      ok: true,
      value: aliceNum,
    });
    using opened = await openPostgresStorage({
      url: restoredDb.url.href,
      instance,
      timeoutMs: 5_000,
    });
    await assertAliceWaitingAsks(opened.db, hub.findTopicPerson, ["a-open"]);
    // Purge joining entry before next restore
    expect(await hub.removeTopicPerson(aliceNum)).toMatchObject({
      ok: true,
      changed: true,
    });
    fence2 = hub.fence;
    await hub.stop();
  }

  // 2. Restore original hubDb (older backup from BEFORE purge!) against the
  //    PG recovery log (which has purge_marker): nobody gets access via N1
  //    and rigged RNG NEVER reissues N1!
  const aliceHex = Buffer.from(aliceNum.slice("person:".length), "hex");
  {
    using hub = await env.open(
      "restore",
      fence2,
      riggedRandom([aliceHex, randomBytes(16)]),
      env.hubDb.url.href,
    );
    expect(await hub.findTopicPerson(ALICE_PRINCIPAL)).toEqual({
      ok: true,
      value: undefined,
    });
    using opened = await openPostgresStorage({
      url: env.hubDb.url.href,
      instance,
      timeoutMs: 5_000,
    });
    const viewerReads = topicViewerReads(opened.db, hub.findTopicPerson);
    expect(await viewerReads.waitingTopicAsks(ALICE_PRINCIPAL)).toEqual({
      ok: true,
      value: [],
    });
    expect(await viewerReads.topicPageAsks(ALICE_PRINCIPAL, "t-1")).toEqual({
      ok: true,
      value: [],
    });
    const bob = await hub.ensureTopicPerson(BOB_PRINCIPAL);
    expect(bob.ok).toBe(true);
    if (bob.ok) expect(bob.personNumber).not.toBe(aliceNum);
    await hub.stop();
  }
}

export async function runRemoveTopicPersonSqlite(): Promise<void> {
  using f = recoveryFixture();
  let aliceNum: string;
  let fence: RecoveryFence;
  {
    using hub = await openSqliteHub(f);
    aliceNum = await expectEnsuredPerson(hub, ALICE_PRINCIPAL);
    fence = hub.fence;
    await hub.stop();
  }
  {
    const { sqlite, db } = connect(f.config);
    try {
      await testWriteTopicRowsSqlite(
        sqlite,
        db,
        f.anchor,
        fence,
        aliceNum,
        generateTopicSessionId(randomBytes),
      );
    } finally {
      sqlite.close();
    }
  }
  {
    using hub = await openSqliteHub(f, "reconcile", fence);
    expect(await hub.findTopicPrincipal(aliceNum)).toEqual({
      ok: true,
      value: ALICE_PRINCIPAL,
    });
    expect(await hub.removeTopicPerson(aliceNum)).toMatchObject({
      ok: true,
      changed: true,
    });
    // Idempotent second removal
    expect(await hub.removeTopicPerson(aliceNum)).toMatchObject({
      ok: true,
      changed: false,
    });
    await assertUnjoined(hub, ALICE_PRINCIPAL, aliceNum);
    await hub.stop();
  }

  // Choice row still keeps aliceNum; recovery_evidence row is gone!
  const { sqlite } = connect(f.config);
  try {
    const answer = sqlite
      .query<{ actor: string }, []>(
        "SELECT actor FROM ask_answer WHERE ask_id='a-1' AND answer_no=1",
      )
      .get();
    expect(answer?.actor).toBe(aliceNum);
    const appliedPurge = sqlite
      .query<{ through_rev: number }, [string]>(
        "SELECT through_rev FROM applied_purge WHERE object_id=?",
      )
      .get(topicPersonObject(aliceNum));
    expect(Number(appliedPurge?.through_rev)).toBe(1);
  } finally {
    sqlite.close();
  }
  const afterFence = await f.anchor.readCoordinator(instance.instanceId);
  expect(afterFence.ok).toBe(true);
  if (afterFence.ok) {
    const ev = await f.anchor.readEvidence(afterFence.value, {
      objectId: topicPersonObject(aliceNum),
      revision: 1,
    });
    expect(ev).toEqual({ ok: true, value: undefined });
  }
}
