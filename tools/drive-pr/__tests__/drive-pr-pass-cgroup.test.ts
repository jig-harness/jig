/**
 * drive-pr suite: Linux per-pass systemd user-scope isolation and process-scan
 * fallback (jig#2988 part 1) — live scope/fallback drive integration, two-agent
 * exclusion, no-cgroup.kill safety, async pre-checkpoint stop under hung bus,
 * real driver SIGKILL takeover recovery, and Condition 6 exec/signal fidelity.
 */
import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { preparePassCgroup } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-cgroup.ts";
import {
  PASS_TOKEN_VARIABLE,
  pendingPassStart,
  stopPendingTasks,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts";
import { pendingPassOf } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pending-pass-record.ts";
import { runRepairPass } from "../../../packages/harness/src/skills/drive-pr/lib/driver/repair.ts";
import { MAILBOX_STOPPED_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import { readLockRow } from "../../../packages/harness/src/skills/drive-pr/lib/state/lock.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import { run } from "../../../plugin/shared/drive/proc.ts";
import {
  lockDirs,
  lockHeld,
  runDrive,
  runDriveIn,
  spawnDriveIn,
  worktreeLockNameFor,
} from "./drive-loop-harness.ts";
import { useDrivePrSuite, writeFixture } from "./drive-pr-harness.ts";
import {
  addForeignDockerContainer,
  addProcEntry,
  addTailscaleSshHelper,
  addUserServiceUnreadable,
  createHungBus,
  detachedUnmarkedPassScript,
  hasSystemdRun,
  initFakeProc,
  linux,
  liveRealProcScope,
  liveScope,
  makeScratch,
  OUR_UID,
  pidAlive,
  scanProc,
  spawnedPids,
  UNREADABLE_PID,
  usePassCgroupCleanup,
  withEnvAsync,
  work,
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
  "Linux per-pass systemd scope isolation (jig#2988 part 1)",
  () => {
    it.skipIf(!liveRealProcScope)(
      "retains locks when a helper detaches and drops JIG_DRIVE_PASS_TOKEN, without killing it",
      async () => {
        const name = "detached-unmarked-helper";
        const { script, pidFile } = detachedUnmarkedPassScript(name);
        const tree = trackedTree(name);
        const { dir, stateDir } = writeFixture(work, tree);
        const r = await runDriveIn(
          dir,
          stateDir,
          [
            "--no-head-sync",
            "--max-rounds",
            "1",
            "--",
            process.execPath,
            script,
          ],
          tree,
        );
        expect(existsSync(pidFile)).toBe(true);
        const helperPid = Number(readFileSync(pidFile, "utf8").trim());
        spawnedPids.push(helperPid);

        expectSpawnExit({ ...r, stdout: null }, 1);
        expect(r.stderr).toContain("NOT releasing this drive's locks");
        const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
        expect(lockHeld(locks.worktree)).toBe(true);
        expect(lockHeld(locks.pr)).toBe(true);
        expect(pidAlive(helperPid)).toBe(true);
      },
      120_000,
    );

    it.skipIf(!liveRealProcScope)(
      "prevents two agents from holding one pull request at the same time while a detached unmarked helper lives",
      async () => {
        const name = "two-agents-exclusion";
        const { script, pidFile, ranFile } = detachedUnmarkedPassScript(name);
        const tree = trackedTree(name);
        const { dir, stateDir } = writeFixture(work, tree);
        const args = [
          "--no-head-sync",
          "--max-rounds",
          "2",
          "--",
          process.execPath,
          script,
        ];

        const agent1 = await runDriveIn(dir, stateDir, args, tree);
        expect(existsSync(pidFile)).toBe(true);
        const helperPid = Number(readFileSync(pidFile, "utf8").trim());
        spawnedPids.push(helperPid);

        expectSpawnExit({ ...agent1, stdout: null }, 1);
        expect(readFileSync(ranFile, "utf8").trim()).toBe("1");

        const agent2Blocked = await runDriveIn(
          dir,
          stateDir,
          ["--take-over", ...args],
          tree,
        );
        expectSpawnExit({ ...agent2Blocked, stdout: null }, 11);
        expect(agent2Blocked.stderr).toContain(
          "The retained pass has not been witnessed gone",
        );
        expect(readFileSync(ranFile, "utf8").trim()).toBe("1");
        expect(pidAlive(helperPid)).toBe(true);

        process.kill(helperPid, "SIGKILL");
        const deadline = Date.now() + 5_000;
        while (pidAlive(helperPid) && Date.now() < deadline)
          await Bun.sleep(25);
        expect(pidAlive(helperPid)).toBe(false);

        const agent2After = await runDriveIn(
          dir,
          stateDir,
          ["--take-over", ...args],
          tree,
        );
        expectSpawnExit({ ...agent2After, stdout: null }, 6);
        expect(readFileSync(ranFile, "utf8").trim()).toBe("2");
      },
      120_000,
    );

    it.skipIf(!liveScope)(
      "clears a foreign non-dumpable Docker container process when the pass owns its scope",
      async () => {
        const name = "foreign-docker-container";
        const procRoot = initFakeProc(name);
        addForeignDockerContainer(procRoot);
        const tree = trackedTree(name);
        const r = await runDrive(
          work,
          [
            "--no-head-sync",
            "--max-rounds",
            "1",
            "--",
            "sh",
            "-c",
            ": pass for 999; exit 0",
          ],
          tree,
          { env: { DRIVE_PR_PROC_ROOT: procRoot } },
        );
        expectSpawnExit({ ...r, stdout: null }, 6);
        expect(r.stderr).not.toContain("LIVENESS_READ_FAILED");
        expect(r.stderr).not.toContain("docker-worker");
      },
      120_000,
    );

    it("clears a new Tailscale SSH helper under an older shared daemon in pass.ancestors (process scan fallback)", () => {
      const name = "tailscale-ssh-fallback";
      const daemonPid = 424_242;
      const procRoot = initFakeProc(
        name,
        `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
      );
      addTailscaleSshHelper(procRoot, { daemonPid });
      const result = scanProc(procRoot, {
        token: "fixture",
        pgid: 42,
        start: 100,
        ancestors: [process.pid, daemonPid, 1],
        cgroup: `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
        cgroupNamespace: readlinkSync("/proc/self/ns/cgroup"),
      });
      expect(result).toEqual({ tasks: [] });
    });

    it.skipIf(!liveScope)(
      "clears a new Tailscale SSH helper while the drive runs with an owned scope",
      async () => {
        const name = "tailscale-ssh-owned";
        const procRoot = initFakeProc(name);
        addTailscaleSshHelper(procRoot, { daemonPid: process.pid });
        const tree = trackedTree(name);
        const r = await runDrive(
          work,
          [
            "--no-head-sync",
            "--max-rounds",
            "1",
            "--",
            "sh",
            "-c",
            ": pass for 999; exit 0",
          ],
          tree,
          { env: { DRIVE_PR_PROC_ROOT: procRoot } },
        );
        expectSpawnExit({ ...r, stdout: null }, 6);
        expect(r.stderr).not.toContain("LIVENESS_READ_FAILED");
        expect(r.stderr).not.toContain("tailscaled");
      },
      120_000,
    );

    it("retains locks when a non-dumpable pass orphan is adopted by systemd --user in the process scan fallback", () => {
      const name = "systemd-user-orphan-fallback";
      const userMgrPid = 424_244;
      const driverCg = `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/driver.service`;
      const initCg = `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/init.scope`;
      const procRoot = initFakeProc(name, driverCg);
      addProcEntry(procRoot, userMgrPid, {
        ticks: 1,
        comm: "systemd",
        cgroup: initCg,
        environ: "unreadable",
      });
      const helperPid = UNREADABLE_PID - 1;
      addProcEntry(procRoot, helperPid, {
        ticks: Number.MAX_SAFE_INTEGER - 1,
        parent: userMgrPid,
        comm: "pass-helper",
        cgroup: initCg,
        environ: "unreadable",
      });
      addProcEntry(procRoot, UNREADABLE_PID, {
        parent: helperPid,
        comm: "pass-orphan",
        cgroup: `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/other.scope`,
        cmdline: "/usr/bin/pass-orphan\0",
        environ: "unreadable",
      });
      const result = scanProc(procRoot, {
        token: "fixture",
        pgid: 42,
        start: 100,
        ancestors: [process.pid, userMgrPid, 1],
        cgroup: driverCg,
        cgroupNamespace: readlinkSync("/proc/self/ns/cgroup"),
      });
      expect(result.unknown).toContain(`pid ${UNREADABLE_PID}`);
    });

    it.skipIf(!liveScope)(
      "keeps an unreadable process inside user@<uid>.service unknown even when the pass owns its scope",
      async () => {
        const name = "condition2-user-service-tree";
        const procRoot = initFakeProc(name);
        addUserServiceUnreadable(procRoot);
        const tree = trackedTree(name);
        const { dir, stateDir } = writeFixture(work, tree);
        const r = await runDriveIn(
          dir,
          stateDir,
          [
            "--no-head-sync",
            "--max-rounds",
            "1",
            "--",
            "sh",
            "-c",
            ": pass for 999; exit 0",
          ],
          tree,
          { env: { DRIVE_PR_PROC_ROOT: procRoot } },
        );
        expectSpawnExit({ ...r, stdout: null }, 1);
        expect(r.stderr).toContain("user-scoped-helper");
        expect(r.stderr).toContain("NOT releasing this drive's locks");
        const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
        expect(lockHeld(locks.worktree)).toBe(true);
        expect(lockHeld(locks.pr)).toBe(true);
      },
      120_000,
    );

    it.skipIf(!liveScope)(
      "re-arms a retained lock via owned scope while foreign Docker and Tailscale helpers stay running",
      async () => {
        const name = "rearm-with-docker-and-tailscale";
        const procRoot = initFakeProc(name);
        const blockerPid = UNREADABLE_PID - 10;
        addUserServiceUnreadable(procRoot, blockerPid);
        addForeignDockerContainer(procRoot, UNREADABLE_PID, UNREADABLE_PID - 1);
        addTailscaleSshHelper(procRoot, {
          daemonPid: process.pid,
          rootHelperPid: UNREADABLE_PID - 3,
          userHelperPid: UNREADABLE_PID - 2,
        });
        const tree = trackedTree(name);
        const { dir, stateDir } = writeFixture(work, tree);
        const args = [
          "--no-head-sync",
          "--max-rounds",
          "1",
          "--",
          "sh",
          "-c",
          ": pass for 999; exit 0",
        ];
        const settings = { env: { DRIVE_PR_PROC_ROOT: procRoot } };

        const stopped = await runDriveIn(dir, stateDir, args, tree, settings);
        expectSpawnExit({ ...stopped, stdout: null }, 1);
        expect(stopped.stderr).toContain("user-scoped-helper");

        rmSync(join(procRoot, String(blockerPid)), { recursive: true });

        const rearmed = await runDriveIn(
          dir,
          stateDir,
          ["--take-over", ...args],
          tree,
          settings,
        );
        expectSpawnExit({ ...rearmed, stdout: null }, 6);
        expect(rearmed.stderr).toContain("recovered a stale PR #999 lock");
        expect(rearmed.stderr).not.toContain("docker-worker");
        expect(rearmed.stderr).not.toContain("tailscaled");
      },
      120_000,
    );

    // ── Decision 1: never kill the whole scope (no cgroup.kill) ────────────────

    it.skipIf(!liveScope)(
      "stopPendingTasks never kills an unmarked detached helper in the pass scope",
      async () => {
        const dir = makeScratch("jig-no-cgkill-");
        const helperPidFile = join(dir, "helper.pid");
        const markedPidFile = join(dir, "marked.pid");
        const procRoot = initFakeProc("no-cgkill-proc");
        const token = "nocgkilltoken123456";
        const passEnv = { ...process.env, [PASS_TOKEN_VARIABLE]: token };
        const script = join(dir, "spawn-both.ts");
        writeFileSync(
          script,
          [
            'import { spawn } from "node:child_process";',
            'import { existsSync, writeFileSync } from "node:fs";',
            `const helperEnv = { ...process.env }; delete helperEnv.${PASS_TOKEN_VARIABLE};`,
            `const h = spawn("sh", ["-c", 'echo $$ > "$0"; exec sleep 60', ${JSON.stringify(helperPidFile)}], { detached: true, env: helperEnv, stdio: "ignore" });`,
            "h.unref();",
            `const m = spawn("sh", ["-c", 'echo $$ > "$0"; trap "" TERM; exec sleep 60', ${JSON.stringify(markedPidFile)}], { detached: true, env: process.env, stdio: "ignore" });`,
            "m.unref();",
            `while (!existsSync(${JSON.stringify(helperPidFile)}) || !existsSync(${JSON.stringify(markedPidFile)})) await Bun.sleep(20);`,
          ].join("\n"),
        );
        const scope = await withEnvAsync(
          { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
          () => preparePassCgroup(token, [process.execPath, script], passEnv),
        );
        expect(scope).not.toBeNull();
        if (!scope) return;
        try {
          let spawnedPid: number | undefined;
          const r = await run(scope.wrapArgv([process.execPath, script]), {
            env: passEnv,
            detached: true,
            onSpawn: (h) => {
              spawnedPid = h.pid;
            },
          });
          expect(r.code).toBe(0);
          const helperPid = Number(readFileSync(helperPidFile, "utf8").trim());
          const markedPid = Number(readFileSync(markedPidFile, "utf8").trim());
          spawnedPids.push(helperPid, markedPid);
          const target: {
            ownedCgroup?: { mode: "scope"; entered: boolean; path?: string };
          } = {};
          scope.sync(target, spawnedPid, true);
          expect(target.ownedCgroup?.entered).toBe(true);

          const ns = readlinkSync("/proc/self/ns/cgroup");
          const res = await stopPendingTasks({
            token,
            pgid: spawnedPid,
            start: pendingPassStart(spawnedPid),
            cgroupNamespace: ns,
            ...(target.ownedCgroup ? { ownedCgroup: target.ownedCgroup } : {}),
          });
          expect(res).toEqual({
            unknown: expect.stringContaining(
              "running in pass cgroup without pass token or process group",
            ),
          });
          expect(pidAlive(helperPid)).toBe(true);
        } finally {
          scope.cleanup();
        }
      },
      30_000,
    );

    // ── Decision 2: async probe before last checkpoint obeys stop during hang ─

    describe("Decision 2: stop arriving while user-bus probe hangs is obeyed with no pass started", () => {
      it.skipIf(!hasSystemdRun)(
        "obeys a mailbox stop arriving while the review pass user-bus probe hangs and starts no pass",
        async () => {
          const procRoot = initFakeProc("stop-hung-review-proc");
          const tree = trackedTree("stop-hung-review");
          const { dir, stateDir } = writeFixture(work, tree);
          const ranFile = join(dir, "ran");
          let sent = false;
          const bus = await createHungBus(() => {
            if (!sent) {
              sent = true;
              void appendDirective(
                join(dir, "drive-mailbox"),
                "999",
                "operator",
                "stop",
              );
            }
          });
          try {
            const r = await runDriveIn(
              dir,
              stateDir,
              [
                "--no-head-sync",
                "--max-rounds",
                "1",
                "--",
                "sh",
                "-c",
                `: pass for 999; echo ran > ${ranFile}`,
              ],
              tree,
              { env: { DRIVE_PR_PROC_ROOT: procRoot, ...bus.env } },
            );
            expect(sent).toBe(true);
            expectSpawnExit({ ...r, stdout: null }, MAILBOX_STOPPED_EXIT);
            expect(existsSync(ranFile)).toBe(false);
          } finally {
            bus.close();
          }
        },
        30_000,
      );

      it.skipIf(!hasSystemdRun)(
        "obeys a stop arriving while the repair pass user-bus probe hangs and starts no pass",
        async () => {
          const procRoot = initFakeProc("stop-hung-repair-proc");
          const scratch = makeScratch("stop-hung-repair-");
          const ranFile = join(scratch, "ran");
          let stopArrived = false;
          const bus = await createHungBus(() => {
            stopArrived = true;
          });
          try {
            const dispatch = await withEnvAsync(
              {
                DRIVE_PR_PROC_ROOT: procRoot,
                DRIVE_PR_CGROUP_ROOT: undefined,
                ...bus.env,
              },
              () =>
                runRepairPass(
                  ["sh", "-c", `echo ran > ${ranFile}`],
                  [],
                  "ci-repair",
                  "gates",
                  async (opts) =>
                    opts?.beforePass && stopArrived
                      ? MAILBOX_STOPPED_EXIT
                      : "clear",
                ),
            );
            expect(stopArrived).toBe(true);
            expect(dispatch).toEqual({
              dispatched: false,
              resumed: false,
              code: MAILBOX_STOPPED_EXIT,
            });
            expect(existsSync(ranFile)).toBe(false);
          } finally {
            bus.close();
          }
        },
        30_000,
      );
    });

    // ── Decision 3 & Condition 5: real driver SIGKILL + real takeover ─────────

    describe("Decision 3 & Condition 5: driver SIGKILL during pass blocks real takeover", () => {
      it("case (i): blocks real takeover and re-arm after driver SIGKILL while pass 1 lives, then admits takeover once pass 1 exits", async () => {
        const name = "sigkill-driver-live-pass";
        const tree = trackedTree(name);
        const { dir, stateDir } = writeFixture(work, tree);
        const passPidFile = join(dir, "pass.pid");
        const releaseFile = join(dir, "release");
        const ranFile = join(dir, "ran.count");
        const passScript = join(dir, `${name}-999.ts`);
        writeFileSync(
          passScript,
          [
            'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
            `const ran = existsSync(${JSON.stringify(ranFile)}) ? Number(readFileSync(${JSON.stringify(ranFile)}, "utf8")) + 1 : 1;`,
            `writeFileSync(${JSON.stringify(ranFile)}, String(ran));`,
            "if (ran === 1) {",
            `  writeFileSync(${JSON.stringify(passPidFile)}, String(process.pid));`,
            `  const end = Date.now() + 60_000;`,
            `  while (!existsSync(${JSON.stringify(releaseFile)}) && Date.now() < end) await Bun.sleep(25);`,
            "}",
          ].join("\n"),
        );

        const args = [
          "--no-head-sync",
          "--max-rounds",
          "2",
          "--",
          process.execPath,
          passScript,
        ];
        const driver1 = spawnDriveIn(dir, stateDir, args, tree);
        expect(await waitForFile(passPidFile)).toBe(true);
        const passPid = Number(readFileSync(passPidFile, "utf8").trim());
        spawnedPids.push(passPid);

        // SIGKILL the real driver while pass 1 is still running.
        driver1.kill("SIGKILL");
        await driver1.exited;
        expect(pidAlive(passPid)).toBe(true);

        // Real --take-over MUST be blocked while pass 1 lives.
        const takeoverBlocked = await runDriveIn(
          dir,
          stateDir,
          ["--take-over", ...args],
          tree,
        );
        expectSpawnExit({ ...takeoverBlocked, stdout: null }, 11);
        expect(takeoverBlocked.stderr).toContain(
          "The retained pass has not been witnessed gone",
        );
        expect(readFileSync(ranFile, "utf8").trim()).toBe("1");

        // Plain re-arm MUST also be blocked while pass 1 lives.
        const rearmBlocked = await runDriveIn(dir, stateDir, args, tree);
        expectSpawnExit({ ...rearmBlocked, stdout: null }, 11);
        expect(readFileSync(ranFile, "utf8").trim()).toBe("1");
        expect(pidAlive(passPid)).toBe(true);

        // Let pass 1 finish cleanly -> real --take-over now succeeds.
        writeFileSync(releaseFile, "go");
        const end = Date.now() + 10_000;
        while (pidAlive(passPid) && Date.now() < end) await Bun.sleep(25);
        expect(pidAlive(passPid)).toBe(false);

        const takeoverAfter = await runDriveIn(
          dir,
          stateDir,
          ["--take-over", ...args],
          tree,
        );
        expectSpawnExit({ ...takeoverAfter, stdout: null }, 6);
        expect(readFileSync(ranFile, "utf8").trim()).toBe("2");
      }, 120_000);

      it.skipIf(!liveRealProcScope)(
        "case (ii): blocks real takeover after driver SIGKILL when only a detached unmarked helper remains in the scope, then clears once collected",
        async () => {
          const name = "sigkill-driver-detached-helper";
          const tree = trackedTree(name);
          const { dir, stateDir } = writeFixture(work, tree);
          const passPidFile = join(dir, "pass.pid");
          const helperPidFile = join(dir, "helper.pid");
          const releasePassFile = join(dir, "release-pass");
          const ranFile = join(dir, "ran.count");
          const passScript = join(dir, `${name}-999.ts`);
          writeFileSync(
            passScript,
            [
              'import { spawn } from "node:child_process";',
              'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
              `const ran = existsSync(${JSON.stringify(ranFile)}) ? Number(readFileSync(${JSON.stringify(ranFile)}, "utf8")) + 1 : 1;`,
              `writeFileSync(${JSON.stringify(ranFile)}, String(ran));`,
              "if (ran === 1) {",
              `  const env = { ...process.env }; delete env.${PASS_TOKEN_VARIABLE};`,
              `  const c = spawn("sh", ["-c", 'echo $$ > "$0"; exec sleep 60', ${JSON.stringify(helperPidFile)}], { detached: true, env, stdio: "ignore" });`,
              "  c.unref();",
              `  while (!existsSync(${JSON.stringify(helperPidFile)})) await Bun.sleep(20);`,
              `  writeFileSync(${JSON.stringify(passPidFile)}, String(process.pid));`,
              `  const end = Date.now() + 60_000;`,
              `  while (!existsSync(${JSON.stringify(releasePassFile)}) && Date.now() < end) await Bun.sleep(25);`,
              "}",
            ].join("\n"),
          );

          const args = [
            "--no-head-sync",
            "--max-rounds",
            "2",
            "--",
            process.execPath,
            passScript,
          ];
          const driver1 = spawnDriveIn(dir, stateDir, args, tree);
          expect(await waitForFile(passPidFile)).toBe(true);
          const passPid = Number(readFileSync(passPidFile, "utf8").trim());
          const helperPid = Number(readFileSync(helperPidFile, "utf8").trim());
          spawnedPids.push(passPid, helperPid);

          // Wait until the driver persists the witnessed scope into the PR lock.
          let recordedScopePath = "";
          const waitScope = Date.now() + 5_000;
          while (Date.now() < waitScope) {
            const row = readLockRow(driveDb(stateDir), "pr-drive-999");
            const pp = row ? pendingPassOf(row) : null;
            if (
              pp &&
              pp !== "unreadable" &&
              pp.ownedCgroup?.entered &&
              pp.ownedCgroup.path
            ) {
              recordedScopePath = pp.ownedCgroup.path;
              break;
            }
            await Bun.sleep(25);
          }
          expect(recordedScopePath).toContain("jig-drive-pass-");

          // SIGKILL the real driver, then let pass 1 exit leaving ONLY the detached helper.
          driver1.kill("SIGKILL");
          await driver1.exited;
          writeFileSync(releasePassFile, "go");
          const passEnd = Date.now() + 10_000;
          while (pidAlive(passPid) && Date.now() < passEnd) await Bun.sleep(25);
          expect(pidAlive(passPid)).toBe(false);
          expect(pidAlive(helperPid)).toBe(true);

          // Real --take-over MUST remain blocked while the detached unmarked helper lives.
          const blocked = await runDriveIn(
            dir,
            stateDir,
            ["--take-over", ...args],
            tree,
          );
          expectSpawnExit({ ...blocked, stdout: null }, 11);
          expect(blocked.stderr).toContain(
            "running in pass cgroup without pass token or process group",
          );
          expect(readFileSync(ranFile, "utf8").trim()).toBe("1");
          expect(pidAlive(helperPid)).toBe(true);

          // Stop the helper -> systemd collects the scope -> real --take-over succeeds.
          process.kill(helperPid, "SIGKILL");
          const cgAbs = join("/sys/fs/cgroup", recordedScopePath.slice(1));
          const helperEnd = Date.now() + 10_000;
          while (
            (pidAlive(helperPid) || existsSync(cgAbs)) &&
            Date.now() < helperEnd
          )
            await Bun.sleep(25);
          expect(pidAlive(helperPid)).toBe(false);
          expect(existsSync(cgAbs)).toBe(false);

          const after = await runDriveIn(
            dir,
            stateDir,
            ["--take-over", ...args],
            tree,
          );
          expectSpawnExit({ ...after, stdout: null }, 6);
          expect(readFileSync(ranFile, "utf8").trim()).toBe("2");
        },
        120_000,
      );

      it.skipIf(!liveScope)(
        "Condition 5 step 1: systemd leaves no unit or scope directory when the launcher is killed before entry",
        async () => {
          const unitListed = (unit: string) =>
            spawnSync(
              "systemctl",
              [
                "--user",
                "list-units",
                "--all",
                "--no-legend",
                "--plain",
                `${unit}.scope`,
              ],
              { encoding: "utf8" },
            ).stdout.trim().length > 0;
          const procRoot = initFakeProc("cond5-step1");
          const s1 = await withEnvAsync(
            { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
            () =>
              preparePassCgroup(
                "step1kill12345678",
                ["/bin/sleep", "30"],
                process.env,
              ),
          );
          expect(s1).not.toBeNull();
          if (!s1) return;
          const unit1 =
            s1.expectedPath
              .split("/")
              .at(-1)
              ?.replace(/\.scope$/, "") ?? "";
          const argv1 = s1.wrapArgv(["/bin/sleep", "30"]);
          const c1 = spawn(argv1[0] ?? "", argv1.slice(1), {
            detached: true,
            stdio: "ignore",
          });
          try {
            if (c1.pid) process.kill(c1.pid, "SIGKILL");
          } catch {
            // Already exited.
          }
          await new Promise((r) => c1.once("close", r));
          await Bun.sleep(250);
          expect(unitListed(unit1)).toBe(false);
          expect(
            existsSync(join("/sys/fs/cgroup", s1.expectedPath.slice(1))),
          ).toBe(false);
          s1.cleanup();
        },
        30_000,
      );
    });

    // ── Condition 6 / Item (iv): Missing binary, exit codes, signals, env, PID ─

    describe("Condition 6: missing binary, exit codes, signals, env, umask, PID, and $ args", () => {
      it("skips wrapping a missing or non-executable binary so spawnFailed and code 127 reach the driver as before", async () => {
        const dir = makeScratch("jig-missing-bin-");
        const nonExec = join(dir, "nonexec.sh");
        writeFileSync(nonExec, "#!/bin/sh\necho hi\n", { mode: 0o644 });
        const procRoot = initFakeProc("missing-bin-proc");
        for (const prog of [
          "/nonexistent-pass-binary-2988",
          "no-such-pass-binary-2988",
          nonExec,
        ]) {
          const s = await withEnvAsync(
            { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
            () => preparePassCgroup("abcdef1234567890", [prog], process.env),
          );
          expect(s).toBeNull();
          let spawned = false;
          const r = await run([prog], {
            detached: true,
            onSpawn: () => {
              spawned = true;
            },
          });
          expect(spawned).toBe(false);
          expect(r.spawnFailed).toBe(true);
          expect(r.code).toBe(127);
        }
      });

      it.skipIf(!liveScope)(
        "preserves exit codes, signals, stdout/stderr, env, umask, PID, and literal $ args through systemd scope",
        async () => {
          const procRoot = initFakeProc("cond6-signals-proc");
          const runRaw = (argv: string[], env: NodeJS.ProcessEnv) =>
            new Promise<{
              pid: number | undefined;
              code: number | null;
              signal: NodeJS.Signals | null;
              stdout: string;
              stderr: string;
            }>((resolve) => {
              const c = spawn(argv[0] ?? "", argv.slice(1), {
                detached: true,
                env,
                stdio: ["ignore", "pipe", "pipe"],
              });
              let stdout = "";
              let stderr = "";
              c.stdout.on("data", (d) => {
                stdout += d.toString();
              });
              c.stderr.on("data", (d) => {
                stderr += d.toString();
              });
              c.on("close", (code, signal) =>
                resolve({ pid: c.pid, code, signal, stdout, stderr }),
              );
            });

          const baseEnv = { ...process.env, JIG_TEST_CANARY: "kept-2988" };
          for (const [label, cmd] of [
            [
              "exit42",
              [
                "/bin/sh",
                "-c",
                'printf "%s|%s|%s|%s|%s" "$$" "$JIG_TEST_CANARY" "$(umask)" "$1" "$2"; printf "err-out" >&2; exit 42',
                "_",
                "$HOME",
                "$$",
              ],
            ],
            ["sigterm", ["/bin/sh", "-c", "kill -TERM $$"]],
            ["sigkill", ["/bin/sh", "-c", "kill -KILL $$"]],
          ] as const) {
            const direct = await runRaw([...cmd], baseEnv);
            const session = await withEnvAsync(
              { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
              () =>
                preparePassCgroup(`token${label}12345678`, [...cmd], baseEnv),
            );
            expect(session).not.toBeNull();
            if (!session) continue;
            try {
              const wDirMode =
                statSync(join(session.witnessPath, "..")).mode & 0o777;
              expect(wDirMode).toBe(0o700);

              const wrapped = await runRaw(session.wrapArgv([...cmd]), baseEnv);
              expect(wrapped.code).toBe(direct.code);
              expect(wrapped.signal).toBe(direct.signal);
              expect(wrapped.stderr).toBe(direct.stderr);
              if (label === "exit42") {
                const parts = wrapped.stdout.split("|");
                const directParts = direct.stdout.split("|");
                expect(parts[0]).toBe(String(wrapped.pid));
                expect(parts[1]).toBe("kept-2988");
                expect(parts[2]).toBe(directParts[2]);
                expect(parts[3]).toBe("$HOME");
                expect(parts[4]).toBe("$$");
                expect(statSync(session.witnessPath).mode & 0o777).toBe(0o600);
                const target: {
                  ownedCgroup?: {
                    mode: "scope";
                    entered: boolean;
                    path?: string;
                    fault?: string;
                  };
                } = {};
                session.sync(target, wrapped.pid, true);
                expect(target.ownedCgroup).toEqual({
                  mode: "scope",
                  entered: true,
                  path: session.expectedPath,
                });
              }
            } finally {
              session.cleanup();
              expect(existsSync(join(session.witnessPath, ".."))).toBe(false);
            }
          }
        },
        30_000,
      );
    });
  },
);
