/**
 * drive-pr suite: scope-entry failure recovery (pending: true instead of
 * permanent fault), unified monotonic expiry for uninspectable pass records
 * (restarted container in another Linux PID namespace, foreign container
 * hostname on the same boot, unreadable scope witness, Windows, macOS before
 * pgid), live-process immunity, and cut-in-half fallback recovery.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_TOKEN_VARIABLE } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts";
import { acquire } from "../../../packages/harness/src/skills/drive-pr/lib/driver/locks.ts";
import {
  pendingPassFault,
  pendingPassOf,
  rememberPendingPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pending-pass-record.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import {
  type LockRow,
  readLockRow,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/lock.ts";
import { lockIdentity } from "../../../plugin/shared/liveness.ts";
import { DRIVE_PACING_ENV, runDriveIn } from "./drive-loop-harness.ts";
import {
  binDir,
  gitCleanEnv,
  SCRIPTS,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  addProcEntry,
  hasBwrap,
  initFakeCgroupTree,
  initFakeProc,
  linux,
  liveRealProcScope,
  makeScratch,
  OUR_UID,
  usePassCgroupCleanup,
  withEnvAsync,
  work,
} from "./drive-pr-pass-cgroup-fixtures.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();
usePassCgroupCleanup();

describe.skipIf(!linux)(
  "Scope entry failures, uninspectable expiry, and cut-in-half fallback",
  () => {
    const pidNs = linux ? readlinkSync("/proc/self/ns/pid") : "pid:[1]";
    const cgNs = linux ? readlinkSync("/proc/self/ns/cgroup") : "cgroup:[1]";

    const wrapToolOnce = (dir: string, tool: string, body: string) => {
      const b = join(dir, `wrap-${tool}`);
      mkdirSync(b, { recursive: true });
      const real = Bun.which(tool);
      if (!real) throw new Error(`missing tool: ${tool}`);
      const wrapper = join(b, tool);
      writeFileSync(
        wrapper,
        `#!/bin/sh\nREAL=${real}\n${body}\nexec "$REAL" "$@"\n`,
      );
      chmodSync(wrapper, 0o755);
      return b;
    };

    it.skipIf(!liveRealProcScope).each([
      [
        "witness mv fails once",
        "mv",
        'case "$*" in */entered) if [ ! -e "$JIG_FAIL_ONCE" ]; then : > "$JIG_FAIL_ONCE"; exit 1; fi;; esac',
      ],
      [
        "systemd-run refuses after probe succeeds",
        "systemd-run",
        'case "$*" in *jig-drive-pass-probe*) ;; *jig-drive-pass-*) if [ ! -e "$JIG_FAIL_ONCE" ]; then : > "$JIG_FAIL_ONCE"; echo "Failed to start transient scope unit: Connection timed out" >&2; exit 1; fi;; esac',
      ],
    ] as const)(
      "real driver never stays permanently blocked when scope entry fails (%s)",
      async (_label, tool, body) => {
        const tree = trackedTree(`entry-fail-${tool}`);
        const { dir, stateDir } = writeFixture(work, tree);
        const ran = join(dir, "ran");
        const args = [
          "--no-head-sync",
          "--max-rounds",
          "2",
          "--",
          "sh",
          "-c",
          `: pass for 999; echo ran >> '${ran}'; exit 0`,
        ];
        const extraBinDir = wrapToolOnce(dir, tool, body);
        const r1 = await runDriveIn(dir, stateDir, args, tree, {
          extraBinDir,
          env: { JIG_FAIL_ONCE: join(dir, "once") },
        });
        expectSpawnExit({ ...r1, stdout: null }, 1);
        expect(existsSync(ran)).toBe(false);
        const r2 = await runDriveIn(dir, stateDir, args, tree);
        expectSpawnExitNot({ ...r2, stdout: null }, 11);
        expect(r2.stderr).not.toContain("pass cgroup witness unreadable");
        expect(existsSync(ran)).toBe(true);
      },
      60_000,
    );

    it.skipIf(!hasBwrap)(
      "restarted container in a private PID namespace blocks with reason, place, and auto-clear time, then proceeds after pass limit + 10m via external clock",
      async () => {
        const tree = trackedTree("ns-container-expiry");
        const { dir, stateDir } = writeFixture(work, tree);
        const log = join(dir, "agents.log");
        const rel = join(dir, "release");
        const script = join(dir, "agent-999.ts");
        writeFileSync(
          script,
          [
            'import { appendFileSync, existsSync } from "node:fs";',
            `const log = ${JSON.stringify(log)};`,
            `const rel = ${JSON.stringify(rel)};`,
            "const first = !existsSync(log);",
            'appendFileSync(log, "AGENT " + process.pid + "\\n");',
            "if (first) {",
            "  const end = Date.now() + 25_000;",
            "  while (!existsSync(rel) && Date.now() < end) await Bun.sleep(20);",
            "}",
          ].join("\n"),
        );
        const uptimeFile = join(dir, "fake-uptime");
        writeFileSync(uptimeFile, "10000.00 10000.00\n");
        const driveCmd = [
          process.execPath,
          join(SCRIPTS, "drive.ts"),
          "999",
          "--no-head-sync",
          "--max-rounds",
          "2",
          "--",
          process.execPath,
          script,
        ];
        const boxEnv = {
          ...gitCleanEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_HANDOFF_DIR: join(dir, "handoff"),
          DRIVE_PR_MAILBOX_DIR: join(dir, "drive-mailbox"),
          DRIVE_PR_CHURN_ROUNDS: "0",
          DRIVE_PR_PASS_TIMEOUT: "30",
          ...DRIVE_PACING_ENV,
          XDG_RUNTIME_DIR: "",
          DBUS_SESSION_BUS_ADDRESS: "",
        };
        const spawnInBox = (cmd: string[]) =>
          Bun.spawn(
            [
              "bwrap",
              "--dev-bind",
              "/",
              "/",
              "--unshare-pid",
              "--proc",
              "/proc",
              "--ro-bind",
              uptimeFile,
              "/proc/uptime",
              "--die-with-parent",
              "--",
              ...cmd,
            ],
            {
              cwd: tree,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "pipe",
              env: boxEnv,
            },
          );
        const agentCount = () =>
          existsSync(log)
            ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
                .length
            : 0;
        const [go2, done2, go3, err2File, code2File, err3File, code3File] = [
          "go2",
          "done2",
          "go3",
          "err2",
          "code2",
          "err3",
          "code3",
        ].map((f) => join(dir, f)) as [
          string,
          string,
          string,
          string,
          string,
          string,
          string,
        ];
        const d1 = spawnInBox(driveCmd);
        let box2: ReturnType<typeof spawnInBox> | null = null;
        try {
          const deadline = Date.now() + 20_000;
          while (agentCount() < 1 && Date.now() < deadline) await Bun.sleep(25);
          expect(agentCount()).toBe(1);
          const row1 = readLockRow(driveDb(stateDir), "pr-drive-999");
          const rec1 = row1 ? pendingPassOf(row1) : null;
          expect(rec1 && rec1 !== "unreadable" ? rec1.limitSec : null).toBe(30);
          expect(rec1 && rec1 !== "unreadable" ? rec1.uptimeSec : null).toBe(
            10_000,
          );
          // Start Container 2 while Container 1 is still alive (after crossing
          // the 1-second ps lstart boundary) so the kernel guarantees a
          // distinct PID namespace inode, immune to nsfs inode reuse.
          const runner2 = join(dir, "box2.ts");
          const runner2Cfg = join(dir, "box2.json");
          writeFileSync(
            runner2Cfg,
            JSON.stringify({
              driveCmd,
              tree,
              go2,
              done2,
              go3,
              err2File,
              code2File,
              err3File,
              code3File,
            }),
          );
          writeFileSync(
            runner2,
            [
              'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
              'const cfg = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8"));',
              "const wait = async (f: string) => { const e = Date.now() + 25_000; while (!existsSync(f) && Date.now() < e) await Bun.sleep(20); };",
              'const runOne = async (ef: string, cf: string) => { const p = Bun.spawn(cfg.driveCmd, { cwd: cfg.tree, stdin: "ignore", stdout: "ignore", stderr: "pipe" }); const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]); writeFileSync(ef, err); writeFileSync(cf, String(code)); };',
              "await wait(cfg.go2);",
              "await runOne(cfg.err2File, cfg.code2File);",
              'writeFileSync(cfg.done2, "");',
              "await wait(cfg.go3);",
              "await runOne(cfg.err3File, cfg.code3File);",
            ].join("\n"),
          );
          await Bun.sleep(1_100);
          box2 = spawnInBox([process.execPath, runner2, runner2Cfg]);
          await Bun.sleep(100);
        } finally {
          try {
            d1.kill("SIGKILL");
          } catch {
            // already exited
          }
          await d1.exited;
        }

        try {
          if (!box2) throw new Error("box2 did not start");
          // 1 second before pass limit (30s) + 10m (600s) = 10630 -> still blocked
          writeFileSync(uptimeFile, "10629.00 10629.00\n");
          writeFileSync(go2, "");
          const dl2 = Date.now() + 25_000;
          while (!existsSync(done2) && Date.now() < dl2) await Bun.sleep(25);
          expect(existsSync(done2)).toBe(true);
          const code2 = Number(readFileSync(code2File, "utf8").trim());
          const err2 = readFileSync(err2File, "utf8");
          expect(code2).toBe(11);
          expect(agentCount()).toBe(1);
          expect(err2).toContain("PID namespace");
          expect(err2).not.toContain("original namespace");
          expect(err2).toContain("state.sqlite");
          expect(err2).toMatch(/clears automatically at \d{4}-\d{2}-\d{2}T/);

          // 1 second after pass limit + 10m = 10631 -> proceeds and says so in one line
          writeFileSync(uptimeFile, "10631.00 10631.00\n");
          writeFileSync(go3, "");
          await box2.exited;
          const code3 = Number(readFileSync(code3File, "utf8").trim());
          const err3 = readFileSync(err3File, "utf8");
          expect(code3).not.toBe(11);
          expect(agentCount()).toBe(2);
          expect(err3).toContain("passed its 30s + 10m limit; proceeding");
        } finally {
          try {
            box2?.kill("SIGKILL");
          } catch {
            // already exited
          }
          await box2?.exited;
        }
      },
      60_000,
    );

    it("applies the unified expiry rule to uninspectable records, ignores wall-clock jumps, never expires live agents/helpers, and handles cut-in-half fallbacks", async () => {
      const stateDir = makeScratch("jig-uninsp-rule-");
      const procRoot = initFakeProc("uninsp-rule");
      const { cgRoot, scopeRel, scopeAbs } = initFakeCgroupTree(
        "uninsp-rule-cg",
        { createScope: true },
      );
      const makeRow = (
        pass: Record<string, unknown>,
        overrides: Partial<LockRow> = {},
      ): LockRow => ({
        name: "pr-drive-999",
        label: "PR #999",
        token: "tok-uninsp-1",
        pid: 999_999,
        start: "1",
        host: lockIdentity().host,
        host_id: lockIdentity().hostId,
        boot_id: lockIdentity().bootId,
        platform: process.platform,
        acquired_at: "2020-01-01T00:00:00.000Z",
        renewed_at: "2099-01-01T00:00:00.000Z",
        detail: JSON.stringify({ pendingPass: pass }),
        ...overrides,
      });
      const base = {
        token: "pass-tok-u1",
        reason: "a pass was running when its driver stopped",
        start: 100,
        ancestors: [process.pid, 1],
        cgroup: `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
        cgroupNamespace: cgNs,
        namespace: pidNs,
        uptimeSec: 50_000,
        limitSec: 120,
        active: true,
        seq: 1,
      };
      const beforeLimit = 50_000 + 120 + 600 - 1;
      const afterLimit = 50_000 + 120 + 600;
      const muchLater = 50_000 + 120 + 100_000;

      // 1. Different PID namespace on same boot (wall clock acquired_at=2020 / renewed_at=2099 ignored)
      const nsRow = makeRow({ ...base, namespace: "pid:[4026539999]" });
      const nsBlocked = await pendingPassFault(
        nsRow,
        null,
        stateDir,
        beforeLimit,
      );
      expect(nsBlocked).toContain("PID namespace");
      expect(nsBlocked).toContain("pr-drive-999");
      expect(nsBlocked).toMatch(/clears automatically at \d{4}-\d{2}-\d{2}T/);
      expect(nsBlocked).not.toContain("original namespace");
      expect(
        await pendingPassFault(nsRow, null, stateDir, afterLimit),
      ).toBeNull();

      // 1b. Restarted container with different container hostname/host_id on the SAME Linux boot:
      // foreign host locks never expire automatically and name drives.ts --clear-lock.
      const diffHostRow: LockRow = {
        ...nsRow,
        host: "other-container-hostname",
        host_id: "other-container-machine-id",
      };
      const diffBlocked = await pendingPassFault(
        diffHostRow,
        null,
        stateDir,
        beforeLimit,
      );
      expect(diffBlocked).toContain("another host or platform");
      expect(diffBlocked).toContain("drives.ts --clear-lock 999");
      expect(diffBlocked).toContain(
        "only when that driver has ended or that computer is off",
      );
      expect(diffBlocked).not.toContain("clears automatically at");
      expect(
        await pendingPassFault(diffHostRow, null, stateDir, afterLimit),
      ).toContain("drives.ts --clear-lock 999");

      await withEnvAsync(
        { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: cgRoot },
        async () => {
          // 2. Unreadable witness (fault) with no live process -> blocks before limit, clears after
          const faultRow = makeRow({
            ...base,
            ownedCgroup: {
              mode: "scope",
              entered: false,
              path: scopeRel,
              fault: "pass cgroup witness unreadable (ENOENT)",
            },
          });
          const fBlocked = await pendingPassFault(
            faultRow,
            null,
            stateDir,
            beforeLimit,
          );
          expect(fBlocked).toContain("pass cgroup witness unreadable");
          expect(fBlocked).toContain("clears automatically at ");
          expect(
            await pendingPassFault(faultRow, null, stateDir, afterLimit),
          ).toBeNull();

          // 3. Cgroup namespace mismatch with no live process -> blocks before limit, clears after
          const cgNsRow = makeRow({
            ...base,
            cgroupNamespace: "cgroup:[1]",
            ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
          });
          expect(
            await pendingPassFault(cgNsRow, null, stateDir, beforeLimit),
          ).toContain("clears automatically at ");
          expect(
            await pendingPassFault(cgNsRow, null, stateDir, afterLimit),
          ).toBeNull();

          // 4. Live agent carrying token STILL blocks even with unreadable witness & way past limit
          addProcEntry(procRoot, 45001, {
            parent: 1,
            pgrp: 45001,
            ticks: 200,
            uid: OUR_UID,
            comm: "live-agent",
            environ: `${PASS_TOKEN_VARIABLE}=pass-tok-u1\0`,
            cgroup: base.cgroup,
          });
          expect(
            await pendingPassFault(faultRow, null, stateDir, muchLater),
          ).not.toBeNull();
          rmSync(join(procRoot, "45001"), { recursive: true, force: true });

          // 5. Detached unmarked helper alive inside owned scope STILL blocks way past limit
          writeFileSync(join(scopeAbs, "cgroup.events"), "populated 1\n");
          writeFileSync(join(scopeAbs, "cgroup.procs"), "45002\n");
          addProcEntry(procRoot, 45002, {
            parent: 1,
            pgrp: 45002,
            ticks: 200,
            uid: OUR_UID,
            comm: "live-helper",
            environ: "PATH=/usr/bin\0",
            cgroup: scopeRel,
          });
          const helperRow = makeRow({
            ...base,
            ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
          });
          const helperFault = await pendingPassFault(
            helperRow,
            null,
            stateDir,
            muchLater,
          );
          expect(helperFault).toContain("pid 45002");
          expect(helperFault).toContain("running in pass cgroup");
          expect(helperFault).not.toContain("clears automatically");
          rmSync(join(procRoot, "45002"), { recursive: true, force: true });
          writeFileSync(join(scopeAbs, "cgroup.events"), "populated 0\n");
          writeFileSync(join(scopeAbs, "cgroup.procs"), "");
        },
      );

      // 6. Cut-in-half fallback file names the exact file + instructions on same boot, clears on different boot_id
      const fbPath = join(stateDir, "pending-pass-tok-uninsp-1.json");
      writeFileSync(fbPath, '{"token":"half');
      const cutRow = makeRow(base);
      const cutFault = await pendingPassFault(
        cutRow,
        null,
        stateDir,
        muchLater,
      );
      expect(cutFault).toContain("the retained pass identity is unreadable");
      expect(cutFault).toContain(fbPath);
      expect(cutFault).toContain("remove");
      const rebootRow = makeRow(base, {
        boot_id: "00000000-0000-4000-8000-000000000001",
      });
      expect(
        await pendingPassFault(rebootRow, null, stateDir, beforeLimit),
      ).toBeNull();

      // 7. Simulated Windows and macOS uninspectable records (subprocess keeps process.platform clean)
      const platProbe = join(stateDir, "plat-probe.ts");
      const platCfg = join(stateDir, "plat-probe.json");
      const pprUrl = pathToFileURL(
        join(
          process.cwd(),
          "packages/harness/src/skills/drive-pr/lib/driver/pending-pass-record.ts",
        ),
      ).href;
      writeFileSync(
        platCfg,
        JSON.stringify({ host: lockIdentity().host, stateDir }),
      );
      writeFileSync(
        platProbe,
        [
          'import { readFileSync } from "node:fs";',
          `import { pendingPassFault } from ${JSON.stringify(pprUrl)};`,
          'const cfg = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8"));',
          "const run = async (platform: string, pass: Record<string, unknown>, nowUptime: number) => {",
          '  Object.defineProperty(process, "platform", { value: platform, configurable: true });',
          '  process.env.DRIVE_PR_PROC_ROOT = "/nonexistent";',
          "  const row = {",
          '    name: "pr-drive-999", label: "PR #999", token: "tok-p1", pid: 999999, start: "1",',
          '    host: cfg.host, host_id: "", boot_id: "",',
          "    platform, acquired_at: new Date().toISOString(), renewed_at: new Date().toISOString(),",
          "    detail: JSON.stringify({ pendingPass: pass }),",
          "  };",
          "  return pendingPassFault(row, null, cfg.stateDir, nowUptime);",
          "};",
          'const base = { token: "t", reason: "r", uptimeSec: 50000, limitSec: 120, active: true, seq: 1 };',
          "const unlimited = { ...base, limitSec: 0 };",
          "const out = {",
          '  macBefore: await run("darwin", base, 50719),',
          '  macAfter: await run("darwin", base, 50720),',
          '  macReboot: await run("darwin", base, 100),',
          '  winBefore: await run("win32", base, 50719),',
          '  winAfter: await run("win32", base, 50720),',
          '  macUnlimitedLater: await run("darwin", unlimited, 200000),',
          '  macUnlimitedReboot: await run("darwin", unlimited, 100),',
          '  winUnlimitedLater: await run("win32", unlimited, 200000),',
          "};",
          "console.log(JSON.stringify(out));",
        ].join("\n"),
      );
      const pr = spawnSync(process.execPath, [platProbe, platCfg], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(pr.status).toBe(0);
      const out = JSON.parse(pr.stdout.trim()) as Record<string, string | null>;
      expect(out.macBefore).toContain("no process group to check");
      expect(out.macBefore).toContain("clears automatically at ");
      expect(out.macAfter).toBeNull();
      expect(out.macReboot).toBeNull();
      expect(out.winBefore).toContain("until the host has restarted");
      expect(out.winBefore).toContain("clears automatically at ");
      expect(out.winAfter).toBeNull();
      expect(out.macUnlimitedLater).toContain("pass deadline disabled");
      expect(out.macUnlimitedLater).not.toContain("clears automatically at ");
      expect(out.macUnlimitedReboot).toBeNull();
      expect(out.winUnlimitedLater).toContain("pass deadline disabled");
      expect(out.winUnlimitedLater).not.toContain("clears automatically at ");
    });

    it("preserves disabled pass deadline (DRIVE_PR_PASS_TIMEOUT=0) without fabricating an expiry limit", async () => {
      const stateDir = makeScratch("jig-zero-limit-");
      const procRoot = initFakeProc("zero-limit");
      const { cgRoot, scopeRel } = initFakeCgroupTree("zero-limit-cg", {
        createScope: true,
      });
      const l1 = {
        stateDir,
        name: "pr-drive-999",
        label: "PR #999",
        what: "PR #999",
        nonce: "tok-zero-1",
      };
      const l2 = {
        stateDir,
        name: "tree-drive",
        label: "tree",
        what: "tree",
        nonce: "tok-zero-2",
      };
      acquire(l1, "999");
      acquire(l2, "999");
      await withEnvAsync(
        {
          DRIVE_PR_PASS_TIMEOUT: "0",
          DRIVE_PR_PROC_ROOT: procRoot,
          DRIVE_PR_CGROUP_ROOT: cgRoot,
        },
        async () => {
          const ok = rememberPendingPass(
            [l1, l2],
            {
              token: "pass-tok-zero",
              pgid: undefined,
              start: 100,
              uptimeSec: 50_000,
            },
            undefined,
            true,
          );
          expect(ok).toBe(true);
          const row = readLockRow(driveDb(stateDir), "pr-drive-999");
          expect(row).not.toBeNull();
          if (!row) return;
          const rec = pendingPassOf(row);
          expect(rec && rec !== "unreadable" ? rec.limitSec : null).toBe(0);

          // Another Linux PID namespace on the same boot must NOT expire at 100 min or much later.
          const nsRow: LockRow = {
            ...row,
            detail: JSON.stringify({
              pendingPass: {
                ...(rec && rec !== "unreadable" ? rec : {}),
                namespace: "pid:[4026539999]",
              },
            }),
          };
          const nsBlocked = await pendingPassFault(
            nsRow,
            null,
            stateDir,
            200_000,
          );
          expect(nsBlocked).toContain("PID namespace");
          expect(nsBlocked).toContain("pass deadline disabled");
          expect(nsBlocked).toContain("state.sqlite");
          expect(nsBlocked).not.toContain("clears automatically at ");

          // Unreadable scope witness with no live pass also stays blocked without fabricating a timer.
          const faultRow: LockRow = {
            ...row,
            detail: JSON.stringify({
              pendingPass: {
                ...(rec && rec !== "unreadable" ? rec : {}),
                cgroupNamespace: cgNs,
                ownedCgroup: {
                  mode: "scope",
                  entered: false,
                  path: scopeRel,
                  fault: "pass cgroup witness unreadable (ENOENT)",
                },
              },
            }),
          };
          const witnessBlocked = await pendingPassFault(
            faultRow,
            null,
            stateDir,
            200_000,
          );
          expect(witnessBlocked).toContain("pass cgroup witness unreadable");
          expect(witnessBlocked).toContain("pass deadline disabled");

          // Host restart still clears an unlimited-pass record.
          const rebootRow: LockRow = {
            ...nsRow,
            boot_id: "00000000-0000-4000-8000-000000000002",
          };
          expect(
            await pendingPassFault(rebootRow, null, stateDir, 50_010),
          ).toBeNull();

          // Inspectable same-namespace record with no live pass still clears immediately.
          expect(
            await pendingPassFault(row, null, stateDir, 50_010),
          ).toBeNull();
        },
      );
    });
  },
);
