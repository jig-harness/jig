/**
 * drive-pr suite: real-driver 5-step SIGKILL matrix (plain start and --take-over,
 * with and without detached unmarked helper) and real full-disk mount proofs
 * for Linux per-pass systemd scope isolation.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  acquire,
  type DriveLock,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/locks.ts";
import { PASS_TOKEN_VARIABLE } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts";
import {
  prepareRoundPass,
  runRoundPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-round.ts";
import {
  pendingPassOf,
  rememberPendingPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pending-pass-record.ts";
import { driverRuntime } from "../../../packages/harness/src/skills/drive-pr/lib/driver/runtime.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import { readLockRow } from "../../../packages/harness/src/skills/drive-pr/lib/state/lock.ts";
import { run } from "../../../plugin/shared/drive/proc.ts";
import {
  lockDirs,
  lockHeld,
  refuseWrites,
  runDriveIn,
  spawnDriveIn,
  worktreeLockNameFor,
} from "./drive-loop-harness.ts";
import {
  binDir,
  DORMANT_ARM,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  copyStateFiles,
  hasBwrap,
  linux,
  liveRealProcScope,
  makeScratch,
  pidAlive,
  spawnedPids,
  usePassCgroupCleanup,
  work,
  writeDriverHook,
  writeStep3MvWrapper,
} from "./drive-pr-pass-cgroup-fixtures.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();
usePassCgroupCleanup();

async function waitForFile(path: string, timeoutMs = 20_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < end) await Bun.sleep(25);
  return existsSync(path);
}

describe.skipIf(!linux)(
  "Linux per-pass scope crash and full-disk durability",
  () => {
    const driveArgs = (cmd: string[], maxRounds = "1") => [
      "--no-head-sync",
      "--max-rounds",
      maxRounds,
      "--",
      ...cmd,
    ];
    const waitDead = async (pid: number, ms = 10_000) => {
      const end = Date.now() + ms;
      while (pidAlive(pid) && Date.now() < end) await Bun.sleep(25);
    };
    const writeSigkillScript = (
      dir: string,
      name: string,
      opts: {
        ranFile: string;
        passPidFile: string;
        releaseFile: string;
        helperPidFile?: string;
      },
    ) => {
      const script = join(dir, `${name}-999.ts`);
      writeFileSync(
        script,
        [
          'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
          opts.helperPidFile
            ? 'import { spawn } from "node:child_process";'
            : "",
          `const ranFile = ${JSON.stringify(opts.ranFile)};`,
          `const count = existsSync(ranFile) ? Number(readFileSync(ranFile, "utf8").trim()) : 0;`,
          `writeFileSync(ranFile, String(count + 1));`,
          "if (count === 0) {",
          ...(opts.helperPidFile
            ? [
                "  const helperEnv = { ...process.env };",
                "  delete helperEnv.JIG_DRIVE_PASS_TOKEN;",
                '  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore", env: helperEnv });',
                `  writeFileSync(${JSON.stringify(opts.helperPidFile)}, String(child.pid));`,
                "  child.unref();",
              ]
            : []),
          `  writeFileSync(${JSON.stringify(opts.passPidFile)}, String(process.pid));`,
          "  const end = Date.now() + 20_000;",
          `  while (!existsSync(${JSON.stringify(opts.releaseFile)}) && Date.now() < end) await Bun.sleep(25);`,
          "}",
        ].join("\n"),
      );
      return script;
    };
    describe("Real-driver 5-step SIGKILL matrix (plain start and --take-over, with and without detached unmarked helper)", () => {
      const steps = [
        "step1-after-record",
        "step2-after-spawn",
        "step3-before-witness",
        "step4-between-witness-and-update",
        "step5-after-pass-ended",
      ] as const;
      const cases = steps.flatMap((step) =>
        ([false, true] as const).map(
          (withHelper) => [step, withHelper] as const,
        ),
      );
      const waitScopeGone = async (cgAbs: string) => {
        const end = Date.now() + 10_000;
        while (cgAbs && existsSync(cgAbs) && Date.now() < end)
          await Bun.sleep(25);
      };
      const readRan = (ranFile: string) =>
        existsSync(ranFile) ? Number(readFileSync(ranFile, "utf8").trim()) : 0;
      const writeCleanPass = (dir: string, tag: string, ranFile: string) => {
        const s = join(dir, `clean-${tag}-999.ts`);
        writeFileSync(
          s,
          [
            'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
            `const f = ${JSON.stringify(ranFile)};`,
            `const n = existsSync(f) ? Number(readFileSync(f, "utf8").trim()) : 0;`,
            `writeFileSync(f, String(n + 1));`,
          ].join("\n"),
        );
        return s;
      };
      const snapLocks = (stateDir: string) =>
        driveDb(stateDir).db.query("SELECT * FROM locks").all() as Record<
          string,
          unknown
        >[];
      const restoreLocks = (
        stateDir: string,
        rows: Record<string, unknown>[],
      ) => {
        const db = driveDb(stateDir).db;
        db.run("DELETE FROM locks");
        db.run("DELETE FROM drive_state");
        db.run("DELETE FROM review_rounds");
        db.run("DELETE FROM counters");
        for (const r of rows) {
          const cols = Object.keys(r);
          db.run(
            `INSERT INTO locks (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
            cols.map((c) => r[c] as string | number | null),
          );
        }
      };

      it.skipIf(!liveRealProcScope).each(cases)(
        "%s (withHelper=%s): never two agents at once, never blocked forever (plain + --take-over)",
        async (step, withHelper) => {
          const name = `${step}-${withHelper ? "helper" : "plain"}`;
          const tree = trackedTree(name);
          const { dir, stateDir } = writeFixture(work, tree);
          const passPidFile = join(dir, "pass.pid");
          const helperPidFile = join(dir, "helper.pid");
          const releaseFile = join(dir, "release");
          const ranFile = join(dir, "ran.count");
          const readyFile = join(dir, "hook.ready");
          const goFile = join(dir, "mv.go");
          const passScript = writeSigkillScript(dir, name, {
            ranFile,
            passPidFile,
            releaseFile,
            ...(withHelper ? { helperPidFile } : {}),
          });
          const recoveryScript = writeCleanPass(dir, name, ranFile);
          const hook = writeDriverHook(dir);
          const args = driveArgs([process.execPath, passScript], "2");
          const recArgs = driveArgs([process.execPath, recoveryScript], "1");
          const env: Record<string, string> = {};
          let extraBinDir: string | undefined;
          let preload: string | undefined;
          if (step === "step3-before-witness") {
            extraBinDir = writeStep3MvWrapper(dir, {
              readyFile,
              goFile,
              ...(withHelper ? { helperPidFile } : {}),
            });
          } else {
            preload = hook;
            env.JIG_HOOK_PASS_MATCH = passScript;
            env.JIG_HOOK_READY = readyFile;
            if (step === "step1-after-record") env.JIG_HOOK_PAUSE = "step1";
            if (step === "step2-after-spawn") {
              env.JIG_HOOK_PAUSE = "step2";
              env.JIG_HOOK_WAIT_FILES = withHelper
                ? `${passPidFile},${helperPidFile}`
                : passPidFile;
            }
            if (step === "step4-between-witness-and-update")
              env.JIG_HOOK_PAUSE = "step4";
            if (step === "step5-after-pass-ended") {
              env.JIG_HOOK_PAUSE = withHelper ? "step5-retain" : "step5-forget";
            }
          }

          const driver1 = spawnDriveIn(dir, stateDir, args, tree, {
            env,
            ...(extraBinDir ? { extraBinDir } : {}),
            ...(preload ? { preload } : {}),
          });

          // For step 5, wait until watch() commits entered:true BEFORE releasing pass 1
          if (step === "step5-after-pass-ended") {
            const wEnd = Date.now() + 10_000;
            while (Date.now() < wEnd) {
              const row = readLockRow(driveDb(stateDir), "pr-drive-999");
              const pp = row ? pendingPassOf(row) : null;
              if (pp && pp !== "unreadable" && pp.ownedCgroup?.entered) break;
              await Bun.sleep(25);
            }
            writeFileSync(releaseFile, "go");
          }

          expect(await waitForFile(readyFile)).toBe(true);

          // Verify exact durable lock record at this step before SIGKILL
          let scopePath = "";
          const waitRow = Date.now() + 5_000;
          while (Date.now() < waitRow) {
            const row = readLockRow(driveDb(stateDir), "pr-drive-999");
            const pp = row ? pendingPassOf(row) : null;
            if (pp && pp !== "unreadable" && pp.ownedCgroup?.path) {
              scopePath = pp.ownedCgroup.path;
              if (step !== "step3-before-witness" || pp.pgid !== undefined) {
                if (
                  step === "step1-after-record" ||
                  step === "step2-after-spawn"
                ) {
                  expect(pp.pgid).toBeUndefined();
                  expect(pp.ownedCgroup.pending).toBe(true);
                  expect(pp.ownedCgroup.entered).toBe(false);
                } else if (
                  step === "step3-before-witness" ||
                  step === "step4-between-witness-and-update"
                ) {
                  expect(pp.pgid).toBeDefined();
                  expect(pp.ownedCgroup.pending).toBe(true);
                  expect(pp.ownedCgroup.entered).toBe(false);
                } else {
                  expect(pp.ownedCgroup.entered).toBe(true);
                }
                break;
              }
            }
            await Bun.sleep(25);
          }
          expect(scopePath).toContain("jig-drive-pass-");
          const cgAbs = join("/sys/fs/cgroup", scopePath.slice(1));

          // SIGKILL the real driver at the exact step
          driver1.kill("SIGKILL");
          await driver1.exited;

          let passPid = 0;
          let helperPid = 0;
          if (existsSync(passPidFile)) {
            passPid = Number(readFileSync(passPidFile, "utf8").trim());
            spawnedPids.push(passPid);
          }
          if (step === "step3-before-witness" && withHelper) {
            // Release mv wrapper so it spawns a detached unmarked helper and exits without writing witness
            writeFileSync(goFile, "go");
            expect(await waitForFile(helperPidFile)).toBe(true);
          }
          if (existsSync(helperPidFile)) {
            helperPid = Number(readFileSync(helperPidFile, "utf8").trim());
            spawnedPids.push(helperPid);
          }

          if (
            withHelper &&
            (step === "step2-after-spawn" ||
              step === "step4-between-witness-and-update")
          ) {
            writeFileSync(releaseFile, "go");
            if (passPid) await waitDead(passPid);
            expect(pidAlive(helperPid)).toBe(true);
          }
          if (step === "step5-after-pass-ended" && !withHelper) {
            if (passPid) await waitDead(passPid);
            await waitScopeGone(cgAbs);
          }

          const hasLiveBlocker =
            step !== "step1-after-record" &&
            !(step === "step5-after-pass-ended" && !withHelper);

          const ranBefore = readRan(ranFile);
          if (hasLiveBlocker) {
            // BOTH plain start AND --take-over MUST be blocked while live (never two agents at once)
            const plainBlocked = await runDriveIn(dir, stateDir, recArgs, tree);
            expectSpawnExit({ ...plainBlocked, stdout: null }, 11);
            expect(readRan(ranFile)).toBe(ranBefore);

            const takeBlocked = await runDriveIn(
              dir,
              stateDir,
              ["--take-over", ...recArgs],
              tree,
            );
            expectSpawnExit({ ...takeBlocked, stdout: null }, 11);
            expect(readRan(ranFile)).toBe(ranBefore);
            if (withHelper) {
              expect(takeBlocked.stderr).toContain(
                "running in pass cgroup without pass token or process group",
              );
            }

            // Stop the live pass / helper and wait for systemd scope collection
            writeFileSync(releaseFile, "go");
            if (step === "step3-before-witness" && !withHelper)
              writeFileSync(goFile, "go");
            if (helperPid && pidAlive(helperPid)) {
              try {
                process.kill(helperPid, "SIGKILL");
              } catch {
                // already gone
              }
              await waitDead(helperPid);
            }
            if (passPid) await waitDead(passPid);
            await waitScopeGone(cgAbs);
            expect(existsSync(cgAbs)).toBe(false);
          } else if (step === "step1-after-record") {
            expect(ranBefore).toBe(0);
          }

          // Snapshot dead-driver lock rows + fallback files to prove BOTH plain start AND --take-over
          const ranAfterLive = readRan(ranFile);
          const savedRows = snapLocks(stateDir);
          const snapDir = join(dir, "state-snap");
          copyStateFiles(stateDir, snapDir);

          // Reset round counters so each recovery proves one fresh pass runs
          driveDb(stateDir).db.run("DELETE FROM drive_state");
          driveDb(stateDir).db.run("DELETE FROM review_rounds");
          driveDb(stateDir).db.run("DELETE FROM counters");

          // Plain start succeeds (never blocked forever)
          const plainOk = await runDriveIn(dir, stateDir, recArgs, tree);
          expectSpawnExit({ ...plainOk, stdout: null }, 6);
          expect(readRan(ranFile)).toBe(ranAfterLive + 1);

          // Restore exact dead-driver locks + state -> --take-over ALSO succeeds
          copyStateFiles(snapDir, stateDir);
          restoreLocks(stateDir, savedRows);
          const takeOk = await runDriveIn(
            dir,
            stateDir,
            ["--take-over", ...recArgs],
            tree,
          );
          expectSpawnExit({ ...takeOk, stdout: null }, 6);
          expect(readRan(ranFile)).toBe(ranAfterLive + 2);
        },
        120_000,
      );
    });

    describe("Real full-disk private mount (bwrap 2 MiB tmpfs) at each write of the record", () => {
      it.skipIf(!liveRealProcScope || !hasBwrap)(
        "proves real ENOSPC on a verified 2 MiB private mount at writes 1 (pre-spawn), 2 (onSpawn), 3 (witness), and 4 (retainHeldPass)",
        async () => {
          const name = "bwrap-full-disk-all-writes";
          const tree = trackedTree(name);
          const { dir, stateDir } = writeFixture(work, tree);
          const mnt = join(dir, "tiny-mnt");
          mkdirSync(mnt, { recursive: true });
          const fxMod = join(
            import.meta.dir,
            "drive-pr-pass-cgroup-fixtures.ts",
          );
          const baseEnv = { DRIVE_PR_ATTACH: "off" };
          for (const phase of ["w1", "w2", "w3", "w4"] as const) {
            const outFile = join(dir, `${phase}-result.json`);
            const code = [
              'import { writeFileSync } from "node:fs";',
              `import { runBwrapFullDiskPhase } from ${JSON.stringify(fxMod)};`,
              `const r = await runBwrapFullDiskPhase(${JSON.stringify(phase)}, ${JSON.stringify(dir)}, ${JSON.stringify(mnt)}, ${JSON.stringify(tree)}, ${JSON.stringify(binDir)}, ${JSON.stringify(basename(stateDir))});`,
              `writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(r));`,
            ].join("\n");
            const res = await run(
              [
                "bwrap",
                "--dev-bind",
                "/",
                "/",
                "--size",
                "2097152",
                "--tmpfs",
                mnt,
                "--",
                process.execPath,
                "-e",
                code,
              ],
              { timeoutSec: 45 },
            );
            expectSpawnExit(
              { exitCode: res.code, stdout: res.stdout, stderr: res.stderr },
              0,
            );
            const r = JSON.parse(readFileSync(outFile, "utf8")) as {
              sd: string;
              script: string;
              ranFile: string;
              relFile: string;
              helperPid?: number;
              cgAbs?: string;
            };
            const args = [
              "--no-head-sync",
              "--max-rounds",
              phase === "w4" ? "1" : "2",
              "--",
              process.execPath,
              r.script,
            ];
            if (phase === "w1") {
              writeFileSync(r.relFile, "go");
              const ok = await runDriveIn(dir, r.sd, args, tree, {
                extraBinDir: binDir,
                env: baseEnv,
              });
              expectSpawnExit({ ...ok, stdout: null }, 6);
              expect(readFileSync(r.ranFile, "utf8").trim()).toBe("1");
              continue;
            }
            const hPid = r.helperPid ?? 0;
            try {
              expect(pidAlive(hPid)).toBe(true);
              const p1 = await runDriveIn(dir, r.sd, args, tree, {
                extraBinDir: binDir,
                env: baseEnv,
              });
              expectSpawnExit({ ...p1, stdout: null }, 11);
              expect(p1.stderr).toContain("running in pass cgroup");
              const p2 = await runDriveIn(
                dir,
                r.sd,
                ["--take-over", ...args],
                tree,
                { extraBinDir: binDir, env: baseEnv },
              );
              expectSpawnExit({ ...p2, stdout: null }, 11);
              expect(readFileSync(r.ranFile, "utf8").trim()).toBe("1");
            } finally {
              if (hPid > 1) {
                try {
                  process.kill(hPid, "SIGKILL");
                } catch {
                  // already gone
                }
              }
            }
            const deadBy = Date.now() + 10_000;
            while (pidAlive(hPid) && Date.now() < deadBy) await Bun.sleep(25);
            const cgEnd = Date.now() + 10_000;
            while (r.cgAbs && existsSync(r.cgAbs) && Date.now() < cgEnd)
              await Bun.sleep(25);
            const ok = await runDriveIn(
              dir,
              r.sd,
              ["--take-over", ...args],
              tree,
              { extraBinDir: binDir, env: baseEnv },
            );
            expectSpawnExit({ ...ok, stdout: null }, 6);
            expect(readFileSync(r.ranFile, "utf8").trim()).toBe(
              phase === "w4" ? "1" : "2",
            );
          }
        },
        120_000,
      );
    });

    describe("Point 2: unwritable pre-spawn record refuses to start any pass", () => {
      it.each(["review", "repair"] as const)(
        "refuses to start a %s pass when neither locks nor fallback can be written, exits 1, and releases locks",
        async (kind) => {
          const name = `unwritable-prespawn-${kind}`;
          const tree = trackedTree(name);
          const fixture =
            kind === "repair"
              ? {
                  threads: [],
                  checkRuns: [DORMANT_ARM],
                  mergeable: "CONFLICTING",
                  mergeStateStatus: "DIRTY",
                }
              : { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] };
          const { dir, stateDir } = writeFixture(fixture, tree);
          const ranFile = join(dir, "should-not-run");
          const locks = lockDirs(
            dir,
            stateDir,
            await worktreeLockNameFor(tree),
          );
          // Block SQLite detail writes before the drive starts.
          const allowWrites = refuseWrites(stateDir, "locks", {}, ["detail"]);
          // Block fallback staging deterministically via preload right before Write 1.
          const hook = join(dir, "block-fallback-hook.ts");
          writeFileSync(
            hook,
            [
              'import { mkdirSync } from "node:fs";',
              'import { join } from "node:path";',
              'import { Database } from "bun:sqlite";',
              "const origRun = Database.prototype.run;",
              "let armed = false;",
              "Database.prototype.run = function (sql: string, ...rest: unknown[]) {",
              '  if (!armed && typeof sql === "string" && sql.includes("UPDATE locks SET detail = ?")) {',
              "    armed = true;",
              '    const rows = this.query("SELECT token FROM locks").all() as { token: string }[];',
              "    for (const r of rows) {",
              `      try { mkdirSync(join(${JSON.stringify(stateDir)}, \`pending-pass-\${r.token}.json.\${process.pid}.tmp\`)); } catch {}`,
              "    }",
              "  }",
              "  return origRun.call(this, sql, ...rest);",
              "};",
            ].join("\n"),
          );
          const args = [
            "--no-head-sync",
            "--max-rounds",
            "1",
            "--",
            "sh",
            "-c",
            `: pass for 999; : > '${ranFile}'; exit 0`,
          ];
          const res = await runDriveIn(dir, stateDir, args, tree, {
            env: {
              BUN_OPTIONS: `--preload ${hook}`,
              ...(kind === "repair"
                ? { DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1" }
                : {}),
            },
          });
          allowWrites();
          expectSpawnExit({ ...res, stdout: null }, 1);
          expect(existsSync(ranFile)).toBe(false);
          expect(res.stderr).toContain(
            "drive.ts: cannot record the pass on disk; refusing to start.",
          );
          expect(lockHeld(locks.worktree)).toBe(false);
          expect(lockHeld(locks.pr)).toBe(false);
        },
        60_000,
      );
    });
  },
);

describe("rememberPendingPass lost lock vs true DB error", () => {
  it("notes takeover, writes no fallback, and returns false when a lock row is replaced or gone", () => {
    const stateDir = makeScratch("jig-rem-lost-");
    for (const mode of ["replaced", "deleted"] as const) {
      driverRuntime.compromised = "";
      const l1: DriveLock = { stateDir, name: "pr-drive-999", what: "PR" };
      const l2: DriveLock = {
        stateDir,
        name: "pr-drive-worktree-abcd",
        what: "worktree",
      };
      acquire(l1, "999");
      acquire(l2, "999");
      const t1 = l1.nonce ?? "";
      const t2 = l2.nonce ?? "";
      const drive = driveDb(stateDir);
      if (mode === "replaced") {
        drive.db.run(
          "UPDATE locks SET token = ? WHERE clone = ? AND name = ?",
          ["successor-tok", drive.clone, l1.name],
        );
      } else {
        drive.db.run("DELETE FROM locks WHERE clone = ? AND name = ?", [
          drive.clone,
          l1.name,
        ]);
      }
      const ok = rememberPendingPass(
        [l1, l2],
        { token: "pass-lost-1", pgid: undefined, start: 100 },
        undefined,
        true,
      );
      expect(ok).toBe(false);
      expect(driverRuntime.compromised).toBe("PR");
      expect(existsSync(join(stateDir, `pending-pass-${t1}.json`))).toBe(false);
      expect(existsSync(join(stateDir, `pending-pass-${t2}.json`))).toBe(false);
      drive.db.run("DELETE FROM locks WHERE clone = ?", [drive.clone]);
    }
    driverRuntime.compromised = "";
  });

  it("still uses fallback on a true SQLite write error without noting takeover", () => {
    const stateDir = makeScratch("jig-rem-dberr-");
    driverRuntime.compromised = "";
    const l1: DriveLock = { stateDir, name: "pr-drive-999", what: "PR" };
    const l2: DriveLock = {
      stateDir,
      name: "pr-drive-worktree-ef01",
      what: "worktree",
    };
    acquire(l1, "999");
    acquire(l2, "999");
    const allow = refuseWrites(stateDir, "locks", {}, ["detail"]);
    try {
      const ok = rememberPendingPass(
        [l1, l2],
        { token: "pass-dberr-1", pgid: undefined, start: 100 },
        undefined,
        true,
      );
      expect(ok).toBe(true);
      expect(driverRuntime.compromised).toBe("");
      expect(existsSync(join(stateDir, `pending-pass-${l1.nonce}.json`))).toBe(
        true,
      );
      expect(existsSync(join(stateDir, `pending-pass-${l2.nonce}.json`))).toBe(
        true,
      );
    } finally {
      allow();
    }
  });

  it("refuses to start a pass in runRoundPass when locks were replaced before spawn", async () => {
    const tree = trackedTree("rem-nospawn");
    const { dir, stateDir } = writeFixture(work, tree);
    driverRuntime.compromised = "";
    const l1: DriveLock = { stateDir, name: "pr-drive-999", what: "PR" };
    const l2: DriveLock = {
      stateDir,
      name: "pr-drive-worktree-1234",
      what: "worktree",
    };
    acquire(l1, "999");
    acquire(l2, "999");
    const t1 = l1.nonce ?? "";
    const t2 = l2.nonce ?? "";
    const ran = join(dir, "should-not-run");
    const prepared = await prepareRoundPass(
      ["sh", "-c", `echo ran > '${ran}'`],
      {
        cwd: tree,
        env: { ...process.env, [PASS_TOKEN_VARIABLE]: "tok-nospawn" },
      },
    );
    expect(prepared.ok).toBe(true);
    const drive = driveDb(stateDir);
    drive.db.run("UPDATE locks SET token = ? WHERE clone = ? AND name = ?", [
      "other-owner",
      drive.clone,
      l1.name,
    ]);
    const threwCode = await runRoundPass(
      prepared,
      {
        round: 1,
        pending: { token: "tok-nospawn", pgid: undefined, start: undefined },
        locks: [l1, l2],
      },
      { cwd: tree },
    ).then(
      () => null,
      (e: unknown) =>
        typeof e === "object" && e !== null && "code" in e
          ? Number((e as { code: unknown }).code)
          : -1,
    );
    expect(threwCode).toBe(11);
    expect(existsSync(ran)).toBe(false);
    expect(driverRuntime.compromised).toBe("PR");
    expect(existsSync(join(stateDir, `pending-pass-${t1}.json`))).toBe(false);
    expect(existsSync(join(stateDir, `pending-pass-${t2}.json`))).toBe(false);
    driverRuntime.compromised = "";
  });
});
