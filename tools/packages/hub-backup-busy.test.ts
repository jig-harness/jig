// Scope: backups taken while the Hub is writing must either succeed (and
// restore) or refuse as `hub-busy`, never as `recovery-unsafe` with advice to
// stop and restore. Real log damage must still refuse as `recovery-unsafe`.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { expect, spyOn, test } from "bun:test";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { Refusal } from "../../packages/hub/src/program/failure.ts";
import { mapBackupFailure } from "../../packages/hub/src/program/recovery-commands.ts";
import {
  recoverAuthority,
  rehearseRestore,
} from "../../packages/hub/src/program/recovery.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { writeBackup } from "../../packages/hub/src/storage/backup.ts";
import { disk } from "../../packages/hub/src/storage/disk-flush.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import { openSources, sourcesConfig } from "./hub-sources-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { hubFiles } from "./hub-restore-fixture.ts";
import { post } from "./hub-viewer-fixture.ts";
import { ALICE, frame } from "./hub-viewer-requests.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import {
  damageLog,
  openLocalRecoveryAnchor,
} from "./recovery-log/local-anchor.ts";

const REPO = "example-owner/sample";
const HOLD_MS = 360_000;

const logAt = (recoveryLogPath: string) => ({
  recoveryLogPath,
  recoveryUrlFile: undefined,
  recoveryOperatorUrlFile: undefined,
});

function openScratch() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-backup-busy-"));
  const { anchor, backup, storage } = hubFiles(dir);
  provision(storage);
  {
    using db = new Database(storage.databasePath);
    db.run("UPDATE instance_root SET quarantine_until=1");
  }
  return {
    dir,
    anchor,
    backup,
    storage,
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function openServing(
  storage: ReturnType<typeof hubFiles>["storage"],
  anchorPath: string,
) {
  const port = openLocalRecoveryAnchor(anchorPath, {
    partitions: ["directory", "work"],
  });
  const clock = createSystemClock();
  const recovered = await recoverAuthority(
    { log: port, coordinator: port },
    storage,
    clock,
    "reconcile",
  );
  return {
    port,
    clock,
    authority: recovered.authority,
    async close() {
      await recovered.authority.stop();
      port[Symbol.dispose]();
    },
  };
}

/** Restore a backup file against the installation's recovery log. */
async function restoreCopy(
  backupPath: string,
  anchorPath: string,
  storage: ReturnType<typeof hubFiles>["storage"],
) {
  const trial = mkdtempSync(join(tmpdir(), "jig-hub-backup-check-"));
  try {
    const dbPath = join(trial, "hub.sqlite");
    copyFileSync(backupPath, dbPath);
    using port = openLocalRecoveryAnchor(anchorPath, {
      partitions: ["directory", "work"],
    });
    const recovered = await recoverAuthority(
      { log: port, coordinator: port },
      { ...storage, databasePath: dbPath },
      createSystemClock(),
      "restore",
    );
    await recovered.authority.stop();
    return recovered.recovery.recoveryEpoch;
  } finally {
    rmSync(trial, { recursive: true, force: true });
  }
}

test("backup succeeds when the Hub writes across partitions between tail reads", async () => {
  using fx = openScratch();
  const live = await openServing(fx.storage, fx.anchor);
  try {
    expect(
      await live.authority.recordDirectoryGrant({
        ...grant,
        destinations: ["work"],
      }),
    ).toEqual({ ok: true, changed: true });

    using reader = openLocalRecoveryAnchor(fx.anchor, {
      partitions: ["directory", "work"],
    });
    let injected = false;
    const racingLog: HostedRecoveryLog = {
      ...reader,
      async readTail(request) {
        const result = await reader.readTail(request);
        if (!injected && request.partition === "directory") {
          injected = true;
          // Append to directory, then to work, after directory was read and
          // before work is read: this creates a split-snapshot serial gap.
          expect(
            await live.authority.recordDirectoryGrant({
              ...grant,
              revision: 2,
              destinations: ["work"],
            }),
          ).toEqual({ ok: true, changed: true });
          expect(
            await live.authority.recordWorkControl({
              requestId: "req-work-1",
              revision: 1,
              target: "issue:example:1",
              action: "stop",
              actor: "alice",
            }),
          ).toEqual({ ok: true, changed: true });
        }
        return result;
      },
    };

    await writeBackup(fx.storage, fx.backup, (copy) =>
      rehearseRestore({ log: racingLog, coordinator: reader }, copy),
    );
    expect(injected).toBe(true);
    expect(existsSync(fx.backup)).toBe(true);
  } finally {
    await live.close();
  }
  expect(await restoreCopy(fx.backup, fx.anchor, fx.storage)).toBe(1);
});

const realDamages: ReadonlyArray<
  readonly [string, (anchor: string, db: string) => void]
> = [
  [
    "missing entry in a partition",
    (anchor) => {
      expect(
        damageLog(
          anchor,
          "DELETE FROM recovery_entry WHERE p='directory' AND seq=1",
          true,
        ),
      ).toBe(1);
    },
  ],
  [
    "missing payload",
    (anchor) => {
      expect(
        damageLog(
          anchor,
          `DELETE FROM recovery_payload WHERE digest=
            (SELECT payload_digest FROM recovery_entry WHERE p='directory' AND seq=1)`,
          true,
        ),
      ).toBe(1);
    },
  ],
  [
    "changed payload",
    (anchor) => {
      expect(
        damageLog(
          anchor,
          `UPDATE recovery_payload SET bytes=x'00' WHERE digest=
            (SELECT payload_digest FROM recovery_entry WHERE p='directory' AND seq=1)`,
          true,
        ),
      ).toBe(1);
    },
  ],
  [
    "tampered entry op_id",
    (anchor) => {
      expect(
        damageLog(
          anchor,
          "UPDATE recovery_entry SET op_id='tampered' WHERE p='directory' AND seq=1",
          true,
        ),
      ).toBe(1);
    },
  ],
  [
    "cross-partition rolled-back head creating a real serial gap",
    (anchor) => {
      // Roll back directory head AND delete its seq=2 entry while work seq=1
      // still depends on directory seq=2's serial/opId.
      let seq = 0;
      let digest = "";
      {
        using db = new Database(anchor, { readonly: true });
        const prev = db
          .query<{ seq: number; entry_digest: string }, []>(
            "SELECT seq,entry_digest FROM recovery_entry WHERE p='directory' AND seq=1",
          )
          .get();
        assert(prev);
        seq = prev.seq;
        digest = prev.entry_digest;
      }
      expect(
        damageLog(
          anchor,
          "DELETE FROM recovery_entry WHERE p='directory' AND seq=2",
          true,
        ),
      ).toBe(1);
      expect(
        damageLog(
          anchor,
          `UPDATE anchor_head SET seq=${seq},digest='${digest}' WHERE p='directory'`,
          true,
        ),
      ).toBe(1);
    },
  ],
  [
    "local database ahead of recovery log",
    (_anchor, dbPath) => {
      using db = new Database(dbPath, { readwrite: true });
      db.run("UPDATE partition_head SET applied_seq=99 WHERE p='directory'");
    },
  ],
];

test.each(realDamages)(
  "real damage (%s) still refuses backup with recovery-unsafe and writes no file",
  async (_name, inflict) => {
    using fx = openScratch();
    const live = await openServing(fx.storage, fx.anchor);
    try {
      expect(
        await live.authority.recordDirectoryGrant({
          ...grant,
          destinations: ["work"],
        }),
      ).toEqual({ ok: true, changed: true });
      expect(
        await live.authority.recordDirectoryGrant({
          ...grant,
          revision: 2,
          destinations: ["work"],
        }),
      ).toEqual({ ok: true, changed: true });
      expect(
        await live.authority.recordWorkControl({
          requestId: "req-work-2",
          revision: 1,
          target: "issue:example:2",
          action: "stop",
          actor: "alice",
        }),
      ).toEqual({ ok: true, changed: true });
    } finally {
      await live.close();
    }

    inflict(fx.anchor, fx.storage.databasePath);
    using port = openLocalRecoveryAnchor(fx.anchor);
    let caught: unknown;
    try {
      await writeBackup(fx.storage, fx.backup, (copy) =>
        rehearseRestore({ log: port, coordinator: port }, copy),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Refusal);
    expect((caught as Refusal).code).toBe("recovery-unsafe");
    expect((caught as Refusal).message).toContain("main.js restore");
    expect(readdirSync(fx.dir).filter((f) => /backup/.test(f))).toEqual([]);
  },
);

test("stale-fence during backup rehearsal refuses as hub-busy without restore advice", async () => {
  using fx = openScratch();
  const live = await openServing(fx.storage, fx.anchor);
  try {
    expect(
      await live.authority.recordDirectoryGrant({
        ...grant,
        destinations: ["work"],
      }),
    ).toEqual({ ok: true, changed: true });
  } finally {
    await live.close();
  }
  using port = openLocalRecoveryAnchor(fx.anchor);
  const fencedLog: HostedRecoveryLog = {
    ...port,
    readTail: async () => ({ ok: false, code: "stale-fence" }),
  };
  let caught: unknown;
  try {
    await writeBackup(fx.storage, fx.backup, (copy) =>
      rehearseRestore({ log: fencedLog, coordinator: port }, copy),
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Refusal);
  expect((caught as Refusal).code).toBe("hub-busy");
  expect((caught as Refusal).message).not.toContain("Stop the Hub");
  expect((caught as Refusal).message).not.toContain("main.js restore");
  expect(readdirSync(fx.dir).filter((f) => /backup/.test(f))).toEqual([]);
});

/** Let the database take `mib` more, without a change to its schema. */
function widen(databasePath: string, mib: number) {
  using db = new Database(databasePath);
  db.run("CREATE TABLE filler(body)");
  db.run("INSERT INTO filler VALUES (zeroblob(?))", [mib * 1024 * 1024]);
  db.run("DROP TABLE filler");
}

test("the copy that a backup's rehearsal makes is paced too, and says when its disk is short", async () => {
  using fx = openScratch();
  widen(fx.storage.databasePath, 9);
  const live = await openServing(fx.storage, fx.anchor);
  const copyPace = { bytesPerSecond: 1024 ** 3 };
  let revision = 0;
  const backUp = () =>
    writeBackup({ ...fx.storage, copyPace }, fx.backup, async (copy) => {
      // The Hub decides after the first copy, so the rehearsal replays that.
      revision += 1;
      await live.authority.recordDirectoryGrant({
        ...grant,
        revision,
        destinations: ["work"],
      });
      using port = openLocalRecoveryAnchor(fx.anchor, {
        partitions: ["directory", "work"],
      });
      return await rehearseRestore({ log: port, coordinator: port }, copy);
    });
  const steps: string[] = [];
  let isShort = true;
  const free = spyOn(disk, "free").mockImplementation((folder) => {
    const copy = folder.includes("-rehearsal-") ? "rehearsal" : "backup";
    steps.push(copy);
    return isShort && copy === "rehearsal" ? 0 : Number.MAX_SAFE_INTEGER;
  });
  try {
    const error = await backUp().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(steps).toEqual(["backup", "backup", "backup", "rehearsal"]);
    // The program's own rehearsal wraps what stopped it.
    for (const met of [error, new Refusal("recovery-unavailable", error)]) {
      const refusal = mapBackupFailure(met, fx.storage.databasePath, fx.backup);
      expect(refusal.code).toBe("storage-unavailable");
      expect(refusal.message).toContain(`${fx.dir}: this disk has too little`);
    }
    expect(readdirSync(fx.dir).filter((f) => /backup/.test(f))).toEqual([]);
    isShort = false;
    await backUp();
    expect(steps.slice(4)).toEqual([
      ...["backup", "backup", "backup"],
      ...["rehearsal", "rehearsal", "rehearsal"],
    ]);
  } finally {
    free.mockRestore();
    await live.close();
  }
  expect(await restoreCopy(fx.backup, fx.anchor, fx.storage)).toBe(1);
});

test("a backup keeps to the configured rate, and one that a signal ended leaves nothing after the next", async () => {
  await withProgram(async ({ cwd, config, run, runBeside }) => {
    const overrides = {
      ...logAt(join(dirname(config.databasePath), "recovery-log.sqlite")),
      backupMiBPerSecond: 1,
    };
    run("provision", overrides);
    widen(config.databasePath, 40);
    const out = join(cwd, "backups");
    mkdirSync(out);
    // At this rate the copy takes 40 seconds, so it is not over by then.
    const preload = join(cwd, "stop-the-copy.js");
    writeFileSync(
      preload,
      `require("node:child_process").spawn("/bin/sh", ["-c", 'until [ -s "$0"/*/hub.sqlite ]; do /bin/sleep 0.05; done; kill -TERM "$1"', ${JSON.stringify(out)}, String(process.pid)], { stdio: "ignore" });`,
    );
    const target = join(out, "hub.sqlite");
    const began = performance.now();
    const stopped = await runBeside("backup", { overrides, preload }, [target]);
    expectSpawnExitNot(stopped, 0, "backup ended by a signal");
    expect(performance.now() - began).toBeLessThan(30_000);
    expect(readdirSync(out)).toEqual([
      expect.stringMatching(/^hub-backup-unfinished-/),
    ]);
    const whole = await runBeside(
      "backup",
      { overrides: { ...overrides, backupMiBPerSecond: 10_000 } },
      [target],
    );
    expectSpawnExit(whole, 0, "backup after a stopped one");
    expect(readdirSync(out)).toEqual(["hub.sqlite"]);
  });
}, 60_000);

async function expectLockedBackupBusy(which: "log" | "database") {
  await withProgram(async ({ cwd, config, run, runBeside }) => {
    const logPath = join(dirname(config.databasePath), "recovery-log.sqlite");
    const overrides = logAt(logPath);
    run("provision", overrides);
    const target = join(cwd, `locked-${which}-backup.sqlite`);
    const file = which === "log" ? logPath : config.databasePath;
    using blocker = new Database(file, { readwrite: true });
    if (which === "database") blocker.run("PRAGMA locking_mode = EXCLUSIVE");
    blocker.run("BEGIN EXCLUSIVE");
    try {
      const result = await runBeside("backup", { overrides }, [target]);
      expectSpawnExit(result, 1, `locked ${which} backup`);
      expect(result.stderr).toContain("hub-busy");
      expect(result.stderr).not.toContain("storage-unavailable");
      expect(result.stderr).not.toContain("recovery-unsafe");
      expect(result.stderr).not.toContain("Stop the Hub");
      expect(result.stderr).not.toContain("main.js restore");
      expect(existsSync(target)).toBe(false);
    } finally {
      blocker.run("ROLLBACK");
    }
  });
}

test("a persistently locked recovery log refuses backup as hub-busy without restore advice", async () => {
  await expectLockedBackupBusy("log");
}, 60_000);

test("a persistently locked database refuses backup as hub-busy rather than storage-unavailable", async () => {
  await expectLockedBackupBusy("database");
}, 60_000);

test("a lock that arrives after the check and before the copy is tried again, and refuses as hub-busy when it stays", async () => {
  await withProgram(async ({ cwd, config, run, runBeside }) => {
    const overrides = logAt(
      join(dirname(config.databasePath), "recovery-log.sqlite"),
    );
    run("provision", overrides);
    /** Lock the database when a copy opens it, for this many copies. */
    const lockedFor = async (copies: number) => {
      const preload = join(cwd, `lock-${copies}-copies.js`);
      writeFileSync(
        preload,
        `const { DatabaseSync } = require("node:sqlite");
const { Database } = require("bun:sqlite");
const exec = DatabaseSync.prototype.exec;
let copies = 0;
DatabaseSync.prototype.exec = function (sql) {
  if (sql !== "BEGIN") return exec.call(this, sql);
  copies += 1;
  require("node:fs").writeSync(2, "copy " + copies + "\\n");
  if (copies > ${copies}) return exec.call(this, sql);
  this.close();
  const blocker = new Database(${JSON.stringify(config.databasePath)});
  blocker.run("PRAGMA locking_mode=EXCLUSIVE");
  blocker.run("BEGIN EXCLUSIVE");
  this.open();
  exec.call(this, "PRAGMA busy_timeout=20");
  const { prepare } = this;
  this.prepare = (text) => {
    try {
      return prepare.call(this, text);
    } finally {
      blocker.run("ROLLBACK");
      blocker.close();
    }
  };
  return exec.call(this, sql);
};`,
      );
      const target = join(cwd, `after-${copies}-locks.sqlite`);
      const result = await runBeside("backup", { overrides, preload }, [
        target,
      ]);
      return { result, target, tries: result.stderr.match(/^copy /gm)?.length };
    };
    const once = await lockedFor(1);
    expectSpawnExit(once.result, 0, "backup after one lock");
    expect(once.tries).toBe(2);
    expect(existsSync(once.target)).toBe(true);
    const always = await lockedFor(9);
    expectSpawnExit(always.result, 1, "backup that is always locked");
    expect(always.result.stderr).toContain("hub-busy");
    expect(always.tries).toBe(4);
    expect(existsSync(always.target)).toBe(false);
  });
}, 60_000);

const BACKUPS = 50;
// Provision, serve, 20 dispatches, 50 concurrent-load backup processes, and up
// to 50 sequential restores (sized like hub-restore.test.ts: base + 5 s each).
const BACKUP_BUSY_TIMEOUT_MS = 60_000 + BACKUPS * 5_000;

test(
  "fifty backups beside a constant stream of writes all succeed or end as hub-busy and every backup restores",
  async () => {
    await withProgram(
      async ({ cwd, config, clock, run, runBeside, serve, enrollment }) => {
        const logPath = join(
          dirname(config.databasePath),
          "recovery-log.sqlite",
        );
        const startedAtMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
        clock.freeze(startedAtMs);
        const apis = await openSources(config.instanceId);
        const overrides = {
          ...logAt(logPath),
          sources: sourcesConfig(cwd, apis.registry),
        };
        const start = { ...apis.start, overrides };
        try {
          run("provision", overrides);
          const succeeded: string[] = [];
          const busy: string[] = [];
          await serve(
            async ({ host, feed }) => {
              clock.freeze(startedAtMs + HOLD_MS);
              apis.open(
                Array.from({ length: 30 }, (_, i) => ({ number: i + 1 })),
              );
              const programs = enrollment(host, REPO);
              await programs.join();
              writeFileSync(
                join(cwd, "viewer.json"),
                JSON.stringify({
                  capabilities: ["work.read", "work.operate"],
                  repositories: [REPO],
                }),
              );
              await programs.administer([
                "allow",
                ALICE,
                "--scope",
                "viewer.json",
              ]);
              const { token } = await programs.administer([
                "token",
                ALICE,
                "--class",
                "human-cli",
              ]);
              for (let i = 1; i <= 20; i += 4)
                await Promise.all(
                  Array.from({ length: 4 }, (_, offset) =>
                    programs.administer(["dispatch", `${REPO}#${i + offset}`]),
                  ),
                );

              const hostEnrollment = openEnrollmentState(
                join(cwd, "state"),
                config.instanceId,
              ).current();
              let writing = true;
              let dirWrites = 0;
              let workWrites = 0;
              const writerHost = (async () => {
                let seq = 1;
                while (writing) {
                  try {
                    const reply = await signedBy(
                      hostEnrollment,
                      hostEnrollment,
                      clock,
                      "/v1/status",
                      {
                        kind: "host.status",
                        v: 1,
                        id: crypto.randomUUID(),
                        payload: {
                          hostSampleSeq: seq++,
                          sampledAtMs: clock.now() + seq,
                          totalSlots: 2,
                          availableSlots: seq % 2 === 0 ? 2 : 1,
                          activeAttempts: seq % 2 === 0 ? 0 : 1,
                          degraded: false,
                          accountWalls: [],
                        },
                      },
                      {
                        "x-jig-recovery-epoch": String(
                          hostEnrollment.recoveryEpoch,
                        ),
                        "x-jig-authority-generation": String(
                          hostEnrollment.authorityGeneration,
                        ),
                      },
                    )();
                    if (reply.status === 200) dirWrites++;
                  } catch {
                    // Hub may stop at the end of the walk.
                  }
                }
              })();
              const writerWork = (async () => {
                let i = 1;
                while (writing) {
                  try {
                    const reply = await post(
                      new URL(feed),
                      "/feed/requests/stop",
                      frame("work.stop", {
                        workId: `issue:github.com:1001:${(i % 20) + 1}`,
                        idempotencyKey: `busy-stop-${i++}`,
                        scope: "drive",
                        reason: "busy backup check",
                      }),
                      String(token),
                    );
                    if (reply.status === 200) workWrites++;
                  } catch {
                    // Hub may stop at the end of the walk.
                  }
                }
              })();

              // Wait until both partitions are actively writing.
              const readyAt = performance.now() + 10_000;
              while (
                (dirWrites < 5 || workWrites < 5) &&
                performance.now() < readyAt
              )
                await Bun.sleep(20);
              expect(dirWrites).toBeGreaterThanOrEqual(5);
              expect(workWrites).toBeGreaterThanOrEqual(5);

              for (let k = 1; k <= BACKUPS; k++) {
                const target = join(cwd, `busy-backup-${k}.sqlite`);
                const result = await runBeside("backup", { overrides }, [
                  target,
                ]);
                if (result.exitCode === 0) {
                  expect(existsSync(target)).toBe(true);
                  succeeded.push(target);
                } else {
                  expect(result.stderr).toContain("hub-busy");
                  expect(result.stderr).not.toContain("recovery-unsafe");
                  expect(result.stderr).not.toContain("Stop the Hub");
                  expect(result.stderr).not.toContain("main.js restore");
                  expect(existsSync(target)).toBe(false);
                  busy.push(result.stderr.trim());
                }
              }
              writing = false;
              await Promise.all([writerHost, writerWork]);
            },
            { ...start, crash: true },
          );

          expect(succeeded.length + busy.length).toBe(BACKUPS);
          expect(succeeded.length).toBeGreaterThanOrEqual(40);

          // Every backup that succeeded must restore cleanly.
          const storage = {
            databasePath: config.databasePath,
            instance: {
              instanceId: config.instanceId,
              generation: config.generation,
              manifestDigest: config.expectedManifestDigest,
            },
          };
          let expectedEpoch = 0;
          for (const file of succeeded) {
            expectedEpoch += 1;
            expect(await restoreCopy(file, logPath, storage)).toBe(
              expectedEpoch,
            );
          }
        } finally {
          await apis[Symbol.asyncDispose]();
        }
      },
    );
  },
  BACKUP_BUSY_TIMEOUT_MS,
);
