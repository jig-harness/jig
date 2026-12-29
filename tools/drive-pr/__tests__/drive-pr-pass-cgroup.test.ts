/**
 * drive-pr suite: Linux per-pass C2 systemd user-scope isolation and Way (a) C3
 * fallback (jig#2988 part 1) — live C2/C3 drive integration, two-agent
 * exclusion, Condition 5 crash cleanup, and Condition 6 exec/signal fidelity.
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
import { pendingPassStart } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts";
import { run } from "../../../plugin/shared/drive/proc.ts";
import {
  lockDirs,
  lockHeld,
  runDrive,
  runDriveIn,
  worktreeLockNameFor,
} from "./drive-loop-harness.ts";
import { useDrivePrSuite, writeFixture } from "./drive-pr-harness.ts";
import {
  addForeignDockerContainer,
  addTailscaleSshHelper,
  addUserServiceUnreadable,
  detachedUnmarkedPassScript,
  initFakeProc,
  linux,
  liveRealProcScope,
  liveScope,
  makeScratch,
  makeUnreadableEnviron,
  OUR_UID,
  pidAlive,
  scanProc,
  spawnedPids,
  UNREADABLE_PID,
  usePassCgroupCleanup,
  withEnv,
  work,
  writeProcStat,
  writeStatus,
} from "./drive-pr-pass-cgroup-fixtures.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();
usePassCgroupCleanup();

describe.skipIf(!linux)(
  "Linux per-pass C2 scope isolation (jig#2988 part 1)",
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
      "clears a foreign non-dumpable Docker container process when the pass owns its cgroup",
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

    it("clears a new Tailscale SSH helper under an older shared daemon in pass.ancestors (C3 fallback)", () => {
      const name = "tailscale-ssh-c3";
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
      "clears a new Tailscale SSH helper while the drive runs with an owned cgroup",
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

    it("retains locks when a non-dumpable pass orphan is adopted by systemd --user in the C3 fallback", () => {
      const name = "systemd-user-orphan-c3";
      const userMgrPid = 424_244;
      const procRoot = initFakeProc(
        name,
        `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/driver.service`,
      );
      const mgrDir = join(procRoot, String(userMgrPid));
      writeProcStat(mgrDir, String(userMgrPid), 1, 1, userMgrPid, "systemd");
      writeStatus(mgrDir, OUR_UID);
      writeFileSync(
        join(mgrDir, "cgroup"),
        `0::/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/init.scope\n`,
      );
      makeUnreadableEnviron(mgrDir);

      const helperPid = UNREADABLE_PID - 1;
      const helperDir = join(procRoot, String(helperPid));
      writeProcStat(
        helperDir,
        String(helperPid),
        Number.MAX_SAFE_INTEGER - 1,
        userMgrPid,
        helperPid,
        "pass-helper",
      );
      writeStatus(helperDir, OUR_UID);
      writeFileSync(
        join(helperDir, "cgroup"),
        `0::/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/init.scope\n`,
      );
      makeUnreadableEnviron(helperDir);

      const orphanDir = join(procRoot, String(UNREADABLE_PID));
      writeProcStat(
        orphanDir,
        String(UNREADABLE_PID),
        Number.MAX_SAFE_INTEGER,
        helperPid,
        UNREADABLE_PID,
        "pass-orphan",
      );
      writeStatus(orphanDir, OUR_UID);
      writeFileSync(join(orphanDir, "cmdline"), "/usr/bin/pass-orphan\0");
      writeFileSync(
        join(orphanDir, "cgroup"),
        `0::/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/other.scope\n`,
      );
      makeUnreadableEnviron(orphanDir);

      const result = scanProc(procRoot, {
        token: "fixture",
        pgid: 42,
        start: 100,
        ancestors: [process.pid, userMgrPid, 1],
        cgroup: `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/driver.service`,
        cgroupNamespace: readlinkSync("/proc/self/ns/cgroup"),
      });
      expect(result.unknown).toContain(`pid ${UNREADABLE_PID}`);
    });

    it.skipIf(!liveScope)(
      "keeps an unreadable process inside user@<uid>.service unknown even when the pass owns its cgroup",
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
      "re-arms a retained lock via ownedCgroup while foreign Docker and Tailscale helpers stay running",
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
          const s = withEnv(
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
        "preserves exit codes, signals, stdout/stderr, env, umask, PID, and literal $ args through C2 scope",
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
            const session = withEnv(
              { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
              () =>
                preparePassCgroup(`token${label}12345678`, [...cmd], baseEnv),
            );
            expect(session).not.toBeNull();
            if (!session) continue;
            try {
              // Witness dir must be private 0700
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
                // Witness file is mode 0600 and validates against wrapped.pid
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

    // ── Condition 5: systemd clears the scope after driver SIGKILL (steps 1-2) ─

    it.skipIf(!liveScope)(
      "Condition 5: systemd collects the scope automatically after driver SIGKILL at step 1 (before entry) and step 2 (entered, pass later exits)",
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

        const procRoot = initFakeProc("cond5-kills");
        // Step 1: kill launcher immediately before pass runs
        const s1 = withEnv(
          { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
          () =>
            preparePassCgroup(
              "step1kill12345678",
              ["/bin/sleep", "30"],
              process.env,
            ),
        );
        expect(s1).not.toBeNull();
        if (s1) {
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
        }

        // Step 2: driver SIGKILL'd while pass runs inside scope; once pass exits, systemd collects scope
        const dir = makeScratch("jig-cond5-step2-");
        const readyFile = join(dir, "ready");
        const s2 = withEnv(
          { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
          () =>
            preparePassCgroup(
              "step2kill12345678",
              ["/bin/sh", "-c", "sleep 1"],
              process.env,
            ),
        );
        expect(s2).not.toBeNull();
        if (s2) {
          const unit2 =
            s2.expectedPath
              .split("/")
              .at(-1)
              ?.replace(/\.scope$/, "") ?? "";
          const cgAbs = join("/sys/fs/cgroup", s2.expectedPath.slice(1));
          const drvScript = join(dir, "drv.ts");
          const wrapped = s2.wrapArgv([
            "/bin/sh",
            "-c",
            'echo $$ > "$1"; sleep 1.0',
            "_",
            readyFile,
          ]);
          writeFileSync(
            drvScript,
            [
              'import { spawn } from "node:child_process";',
              `const argv = ${JSON.stringify(wrapped)};`,
              'const c = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" });',
              'await new Promise((r) => c.once("close", r));',
            ].join("\n"),
          );
          const drv = spawn(process.execPath, [drvScript], { stdio: "ignore" });
          const deadline = Date.now() + 5_000;
          while (!existsSync(readyFile) && Date.now() < deadline)
            await Bun.sleep(20);
          expect(existsSync(readyFile)).toBe(true);
          const passPid = Number(readFileSync(readyFile, "utf8").trim());
          spawnedPids.push(passPid);
          expect(pendingPassStart(passPid)).toBeDefined();
          expect(existsSync(cgAbs)).toBe(true);

          // SIGKILL the driver while pass is active inside the scope
          if (drv.pid) process.kill(drv.pid, "SIGKILL");
          await new Promise((r) => drv.once("close", r));
          // Scope remains while pass still runs
          expect(unitListed(unit2)).toBe(true);
          // Wait for pass to finish on its own -> systemd collects unit and cgroup dir
          const endWait = Date.now() + 5_000;
          while (
            (pidAlive(passPid) || existsSync(cgAbs) || unitListed(unit2)) &&
            Date.now() < endWait
          )
            await Bun.sleep(50);
          expect(pidAlive(passPid)).toBe(false);
          expect(existsSync(cgAbs)).toBe(false);
          expect(unitListed(unit2)).toBe(false);
          s2.cleanup();
        }
      },
      30_000,
    );
  },
);
