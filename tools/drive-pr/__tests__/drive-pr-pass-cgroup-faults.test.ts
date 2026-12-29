/**
 * drive-pr suite: Condition 1 fault table, --collect ENOENT rules, witness file
 * validation, moved-process handling under user@<uid>.service, user-service
 * opt-out, gate-tool lookup, Plan Test 6 fallback, and bounded hung-bus wait
 * for Linux per-pass systemd scope isolation.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  acquireAfterPendingPass,
  acquireObservedLock,
  type DriveLock,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/locks.ts";
import {
  inspectOwnedCgroup,
  type OwnedCgroup,
  preparePassCgroup,
  verifyWitnessFile,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-cgroup.ts";
import { PASS_TOKEN_VARIABLE } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts";
import {
  fallbackPendingPass,
  observedPendingPassClear,
  pendingPassFault,
  pendingPassMeta,
  rememberPendingPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pending-pass-record.ts";
import {
  readLock,
  recheckPendingPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/lock-listing.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import {
  type LockRow,
  readLockRow,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/lock.ts";
import { lockIdentity } from "../../../plugin/shared/liveness.ts";
import { refuseWrites } from "./drive-loop-harness.ts";
import { SCRIPTS, useDrivePrSuite } from "./drive-pr-harness.ts";
import {
  addForeignDockerContainer,
  addProcEntry,
  addTailscaleSshHelper,
  addUserServiceUnreadable,
  createHungBus,
  FOREIGN_UID,
  hasSystemdRun,
  initFakeCgroupTree,
  initFakeProc,
  linux,
  liveScope,
  makeScratch,
  OUR_UID,
  scanProc,
  UNREADABLE_PID,
  usePassCgroupCleanup,
  withEnv,
  withEnvAsync,
} from "./drive-pr-pass-cgroup-fixtures.ts";

useDrivePrSuite();
usePassCgroupCleanup();

describe.skipIf(!linux)(
  "Linux per-pass systemd scope faults and fallbacks",
  () => {
    describe("Condition 1 fault table and --collect ENOENT rules", () => {
      const ns = linux ? readlinkSync("/proc/self/ns/cgroup") : "cgroup:[1]";

      it("judges an old record without ownedCgroup as today (foreign Docker stays unknown)", () => {
        const procRoot = initFakeProc("old-record-no-owned");
        addForeignDockerContainer(procRoot);
        const res = scanProc(procRoot, {
          token: "tok",
          pgid: 42,
          start: 100,
          ancestors: [process.pid, 1],
          cgroup: `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
          cgroupNamespace: ns,
        });
        expect(res.unknown).toContain("docker-worker");
      });

      it("covers every inspectOwnedCgroup fault and --collect ENOENT boundary", () => {
        const { cgRoot, scopeRel, scopeAbs } = initFakeCgroupTree(
          "cond1-faults",
          { createScope: false },
        );
        const emptyRoot = makeScratch("jig-non-cg-root-");
        withEnv({ DRIVE_PR_CGROUP_ROOT: cgRoot }, () => {
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ),
          ).toEqual({
            kind: "ok",
            pids: new Set(),
            path: scopeRel,
          });

          const neverEntered = inspectOwnedCgroup(
            { mode: "scope", entered: false, path: scopeRel },
            ns,
            ns,
          );
          expect(neverEntered.kind).toBe("unknown");

          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: false, path: scopeRel, fault: "torn" },
              ns,
              ns,
            ),
          ).toEqual({ kind: "unknown", reason: "torn" });

          expect(
            inspectOwnedCgroup({ mode: "scope", entered: true }, ns, ns).kind,
          ).toBe("unknown");

          for (const badNs of [undefined, "cgroup:[999]"]) {
            expect(
              inspectOwnedCgroup(
                { mode: "scope", entered: true, path: scopeRel },
                badNs,
                ns,
              ).kind,
            ).toBe("unknown");
          }

          for (const bad of ["/", "relative", "/a/../b", "/a//b", "/a\nb"]) {
            expect(
              inspectOwnedCgroup(
                { mode: "scope", entered: true, path: bad },
                ns,
                ns,
              ).kind,
            ).toBe("unknown");
          }

          const targetDir = makeScratch("jig-sym-target-");
          symlinkSync(targetDir, scopeAbs);
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");
          rmSync(scopeAbs, { force: true });

          mkdirSync(scopeAbs, { recursive: true });
          writeFileSync(join(scopeAbs, "cgroup.procs"), "");
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");

          writeFileSync(join(scopeAbs, "cgroup.events"), "populated 1\n");
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");

          writeFileSync(join(scopeAbs, "cgroup.procs"), "not-a-pid\n");
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");

          writeFileSync(join(scopeAbs, "cgroup.procs"), "12345\n");
          symlinkSync(targetDir, join(scopeAbs, "escape"));
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");
          rmSync(join(scopeAbs, "escape"), { force: true });

          const sub = join(scopeAbs, "nested");
          mkdirSync(sub);
          writeFileSync(join(sub, "cgroup.procs"), "54321\n");
          const okScan = inspectOwnedCgroup(
            { mode: "scope", entered: true, path: scopeRel },
            ns,
            ns,
          );
          expect(okScan.kind).toBe("ok");
          if (okScan.kind === "ok")
            expect([...okScan.pids].sort((a, b) => a - b)).toEqual([
              12345, 54321,
            ]);
        });

        const restarted = initFakeCgroupTree("cond1-restarted", {
          createScope: false,
          createAppSlice: false,
        });
        withEnv({ DRIVE_PR_CGROUP_ROOT: restarted.cgRoot }, () => {
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: restarted.scopeRel },
              ns,
              ns,
            ),
          ).toEqual({
            kind: "ok",
            pids: new Set(),
            path: restarted.scopeRel,
          });
        });

        withEnv({ DRIVE_PR_CGROUP_ROOT: emptyRoot }, () => {
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");
        });
      });

      it("keeps a live pass leader that left its recorded cgroup unknown, and catches unmarked scope members", () => {
        const { cgRoot, scopeRel } = initFakeCgroupTree("cond1-leader-left", {
          procs: "77777\n",
          events: "populated 1\n",
        });
        const procRoot = initFakeProc("cond1-leader-left-proc");
        const leaderPid = 66666;
        addProcEntry(procRoot, leaderPid, {
          ticks: 100,
          comm: "pass-leader",
          cgroup: `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/other.scope`,
          environ: `${PASS_TOKEN_VARIABLE}=tok\0`,
        });
        const basePass = {
          token: "tok",
          pgid: leaderPid,
          start: 100,
          ancestors: [process.pid, 1],
          cgroupNamespace: ns,
          ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
        };
        const leftRes = scanProc(procRoot, basePass, {
          DRIVE_PR_CGROUP_ROOT: cgRoot,
        });
        expect(leftRes.unknown).toContain("pass left its recorded cgroup");

        rmSync(join(procRoot, String(leaderPid)), { recursive: true });
        addProcEntry(procRoot, 77777, {
          ticks: 200,
          comm: "detached-daemon",
          cgroup: scopeRel,
          environ: "CLEAN=1\0",
        });
        const unmarkedRes = scanProc(procRoot, basePass, {
          DRIVE_PR_CGROUP_ROOT: cgRoot,
        });
        expect(unmarkedRes.unknown).toContain(
          "running in pass cgroup without pass token or process group",
        );
      });

      it("clears foreign Docker and Tailscale while keeping user@<uid>.service unknown under a witnessed collected scope", () => {
        const { cgRoot, scopeRel } = initFakeCgroupTree(
          "det-docker-tailscale",
          { createScope: false },
        );
        const procRoot = initFakeProc("det-docker-tailscale-proc");
        addForeignDockerContainer(procRoot);
        addTailscaleSshHelper(procRoot, {
          daemonPid: process.pid,
          rootHelperPid: UNREADABLE_PID - 3,
          userHelperPid: UNREADABLE_PID - 2,
        });
        const ownedPass = {
          token: "tok-det",
          pgid: 42,
          start: 100,
          ancestors: [process.pid, 1],
          cgroup: `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
          cgroupNamespace: ns,
          ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
        };
        expect(
          scanProc(procRoot, ownedPass, { DRIVE_PR_CGROUP_ROOT: cgRoot }),
        ).toEqual({ tasks: [] });

        addUserServiceUnreadable(procRoot);
        const blocked = scanProc(procRoot, ownedPass, {
          DRIVE_PR_CGROUP_ROOT: cgRoot,
        });
        expect(blocked.unknown).toContain("user-scoped-helper");
      });
    });

    describe("witness file validation (missing, torn, somebody else's, forged)", () => {
      const want = `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/jig-drive-pass-deadbeef-1-abcdef123456.scope`;

      it("accepts only a mode-safe regular file owned by us with exact PID and exact scope path", () => {
        const dir = makeScratch("jig-witness-");
        chmodSync(dir, 0o700);
        const valid = join(dir, "ok");
        writeFileSync(valid, `4242\n0::${want}\n`, { mode: 0o600 });
        expect(verifyWitnessFile(valid, want, 4242, OUR_UID)).toBeNull();

        expect(verifyWitnessFile(join(dir, "missing"), want, 4242)).toContain(
          "unreadable",
        );

        for (const [name, body, wantErr] of [
          ["torn1", `4242\n0::${want}`, "torn"],
          ["torn2", "4242\n", "torn"],
          ["empty", "", "empty"],
          ["huge", "a".repeat(5000), "oversized"],
        ] as const) {
          const f = join(dir, name);
          writeFileSync(f, body, { mode: 0o600 });
          expect(verifyWitnessFile(f, want, 4242)).toContain(wantErr);
        }

        expect(verifyWitnessFile(valid, want, 4242, FOREIGN_UID)).toContain(
          "user id",
        );

        const grpWrite = join(dir, "grp");
        writeFileSync(grpWrite, `4242\n0::${want}\n`, { mode: 0o620 });
        chmodSync(grpWrite, 0o620);
        expect(verifyWitnessFile(grpWrite, want, 4242)).toContain("mode");

        const sym = join(dir, "sym");
        symlinkSync(valid, sym);
        expect(verifyWitnessFile(sym, want, 4242)).toContain("unreadable");

        const subdir = join(dir, "adir");
        mkdirSync(subdir);
        expect(verifyWitnessFile(subdir, want, 4242)).toContain("type/mode");
        const fifo = join(dir, "afifo");
        if (spawnSync("mkfifo", [fifo]).status === 0)
          expect(verifyWitnessFile(fifo, want, 4242)).toContain("type/mode");

        expect(verifyWitnessFile(valid, want, 9999)).toContain("pid 4242");

        const forged = join(dir, "forged");
        const fakeScope = `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/jig-drive-pass-deadbeef-1-abcdef123456.scope`;
        writeFileSync(forged, `4242\n0::${fakeScope}\n`, { mode: 0o600 });
        expect(verifyWitnessFile(forged, want, 4242)).toContain("path");
      });
    });

    it("item (iii): a pass process moved to another group under user@<uid>.service stays unknown when unreadable and is found by mark when readable", () => {
      const ns = readlinkSync("/proc/self/ns/cgroup");
      const { cgRoot, scopeRel } = initFakeCgroupTree("item3-moved", {
        createScope: false,
      });
      const otherUserCg = `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/moved-elsewhere.scope`;
      const procRoot = initFakeProc("item3-moved-proc");
      const pass = {
        token: "tok-item3",
        pgid: 42,
        start: 100,
        ancestors: [process.pid, 1],
        cgroupNamespace: ns,
        ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
      };

      addProcEntry(procRoot, 88881, {
        comm: "moved-unreadable",
        cgroup: otherUserCg,
        environ: "unreadable",
      });
      expect(
        scanProc(procRoot, pass, { DRIVE_PR_CGROUP_ROOT: cgRoot }).unknown,
      ).toContain("pid 88881");

      rmSync(join(procRoot, "88881"), { recursive: true });
      addProcEntry(procRoot, 88882, {
        comm: "moved-marked",
        cgroup: otherUserCg,
        environ: `${PASS_TOKEN_VARIABLE}=tok-item3\0`,
      });
      const markedRes = scanProc(procRoot, pass, {
        DRIVE_PR_CGROUP_ROOT: cgRoot,
      });
      expect(markedRes.unknown).toBeUndefined();
      expect(markedRes.tasks?.map((t) => t.pid)).toEqual([88882]);
    });

    describe("a drive inside a user service takes no scope", () => {
      it("returns null from preparePassCgroup when /proc/self/cgroup is inside user@<uid>.service without any env var", async () => {
        for (const cg of [
          `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/jig-dispatcher.service`,
          `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/other-user.service`,
        ]) {
          const procRoot = initFakeProc(`user-svc-${cg.split("/").at(-1)}`, cg);
          const env = { ...process.env };
          delete env.JIG_DISPATCHER_UNIT;
          const session = await withEnvAsync(
            { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
            () => preparePassCgroup("tok1234567890ab", ["/bin/true"], env),
          );
          expect(session).toBeNull();
        }
      });

      it.skipIf(!liveScope)(
        "takes no scope inside a real systemd --user service unit",
        () => {
          const probeScript = join(makeScratch("jig-usersvc-"), "check.ts");
          const modUrl = pathToFileURL(
            join(SCRIPTS, "lib/driver/pass-cgroup.ts"),
          ).href;
          writeFileSync(
            probeScript,
            [
              `import { preparePassCgroup } from ${JSON.stringify(modUrl)};`,
              "const env = { ...process.env };",
              "delete env.JIG_DISPATCHER_UNIT;",
              'const s = await preparePassCgroup("abcdef1234567890", ["/bin/true"], env);',
              "console.log(JSON.stringify({ tookScope: s !== null }));",
            ].join("\n"),
          );
          const r = spawnSync(
            "systemd-run",
            [
              "--user",
              "--wait",
              "--pipe",
              "--collect",
              "--quiet",
              `--unit=jig-drive-pass-test-svc-${process.pid}`,
              "--",
              process.execPath,
              probeScript,
            ],
            { encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" },
          );
          expect(r.status).toBe(0);
          expect(JSON.parse(r.stdout.trim())).toEqual({ tookScope: false });
        },
        30_000,
      );
    });

    // ── Decision 4: gate tool lookup (absolute paths; missing tool = fallback) ─

    describe("Decision 4: gate tool lookup before wrapping", () => {
      it.skipIf(!liveScope)(
        "falls back to no scope before start whenever any gate tool (systemd-run, sh, cat, mv) is missing from PATH",
        async () => {
          const procRoot = initFakeProc("gate-tools-missing");
          const allTools = ["systemd-run", "sh", "cat", "mv"] as const;
          for (const omit of allTools) {
            const bin = makeScratch(`jig-no-${omit}-`);
            for (const tool of [...allTools, "true"]) {
              if (tool === omit) continue;
              const src = Bun.which(tool);
              if (src) symlinkSync(src, join(bin, tool));
            }
            const s = await withEnvAsync(
              { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
              () =>
                preparePassCgroup("abcdef1234567890", ["true"], {
                  ...process.env,
                  PATH: bin,
                }),
            );
            expect(s).toBeNull();
          }

          // When all four tools are present, wrapArgv embeds absolute paths for sh, cat, and mv.
          const complete = makeScratch("jig-all-tools-");
          for (const tool of [...allTools, "true"]) {
            const src = Bun.which(tool);
            if (src) symlinkSync(src, join(complete, tool));
          }
          const ok = await withEnvAsync(
            { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
            () =>
              preparePassCgroup("abcdef1234567890", ["true"], {
                ...process.env,
                PATH: complete,
              }),
          );
          expect(ok).not.toBeNull();
          if (ok) {
            try {
              const wrapped = ok.wrapArgv(["true"]);
              const sep = wrapped.indexOf("--");
              expect(wrapped[sep + 1]).toBe(join(complete, "sh"));
              expect(wrapped[sep + 7]).toBe(join(complete, "cat"));
              expect(wrapped[sep + 8]).toBe(join(complete, "mv"));
            } finally {
              ok.cleanup();
            }
          }
        },
        30_000,
      );
    });

    // ── Plan Test 6 & Item (v) Hung User Bus ───────────────────────────────────

    it("Plan Test 6: falls back cleanly to process scan when systemd-run --user is unavailable", async () => {
      const procRoot = initFakeProc("plan-test-6");
      const envNoBus = { ...process.env };
      delete envNoBus.XDG_RUNTIME_DIR;
      delete envNoBus.DBUS_SESSION_BUS_ADDRESS;
      const s1 = await withEnvAsync(
        { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
        () => preparePassCgroup("abcdef1234567890", ["/bin/true"], envNoBus),
      );
      expect(s1).toBeNull();

      const envNoBin = { ...process.env, PATH: "/nonexistent" };
      const s2 = await withEnvAsync(
        { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
        () => preparePassCgroup("abcdef1234567890", ["/bin/true"], envNoBin),
      );
      expect(s2).toBeNull();

      addForeignDockerContainer(procRoot);
      const ns = readlinkSync("/proc/self/ns/cgroup");
      const res = scanProc(procRoot, {
        token: "tok",
        pgid: 42,
        start: 100,
        ancestors: [process.pid, 1],
        cgroup: `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
        cgroupNamespace: ns,
      });
      expect(res.unknown).toContain("docker-worker");
    });

    it.skipIf(!hasSystemdRun)(
      "item (v): bounded wait on a hung user bus falls back before the pass starts",
      async () => {
        const procRoot = initFakeProc("hung-bus-proc");
        const bus = await createHungBus();
        try {
          const env: NodeJS.ProcessEnv = { ...process.env, ...bus.env };
          const t0 = performance.now();
          const session = await withEnvAsync(
            { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
            () =>
              preparePassCgroup(
                "abcdef1234567890",
                ["/bin/true"],
                env,
                undefined,
                600,
              ),
          );
          const elapsed = performance.now() - t0;
          expect(session).toBeNull();
          expect(elapsed).toBeGreaterThanOrEqual(450);
          expect(elapsed).toBeLessThan(4_000);
        } finally {
          bus.close();
        }
      },
      30_000,
    );

    describe("Point 1: pre-spawn pending ownedCgroup states and non-blocking transitions", () => {
      const pidNs = linux ? readlinkSync("/proc/self/ns/pid") : "pid:[1]";
      const cgNs = linux ? readlinkSync("/proc/self/ns/cgroup") : "cgroup:[1]";
      const deadRow = (
        detail: Record<string, unknown> | null,
        bootId = lockIdentity().bootId,
      ): LockRow => ({
        name: "pr-drive-999",
        label: "PR #999",
        token: "tok-dead-1",
        pid: 999_999,
        start: "1",
        host: lockIdentity().host,
        host_id: lockIdentity().hostId,
        boot_id: bootId,
        platform: process.platform,
        acquired_at: new Date().toISOString(),
        renewed_at: new Date().toISOString(),
        detail: detail ? JSON.stringify(detail) : null,
      });

      it("distinguishes pending (not entered yet) scope states without clearing unreadable doubts", async () => {
        const { cgRoot, scopeRel, scopeAbs } = initFakeCgroupTree(
          "pending-scope",
          { createScope: false },
        );
        const emptyRoot = makeScratch("jig-pending-noncg-");
        const pend = {
          mode: "scope" as const,
          entered: false,
          path: scopeRel,
          pending: true,
        };
        withEnv({ DRIVE_PR_CGROUP_ROOT: cgRoot }, () => {
          // Never started / scope gone under live cgroup2 parent -> pending empty
          expect(inspectOwnedCgroup(pend, cgNs, cgNs)).toEqual({
            kind: "pending",
            pids: new Set(),
            path: scopeRel,
          });
          // Fault still forces unknown even if pending is set
          expect(
            inspectOwnedCgroup({ ...pend, fault: "bad" }, cgNs, cgNs),
          ).toEqual({ kind: "unknown", reason: "bad" });
          // Namespace mismatch -> unknown
          expect(inspectOwnedCgroup(pend, "cgroup:[0]", cgNs).kind).toBe(
            "unknown",
          );
          // Empty live scope (populated 0) -> pending empty
          mkdirSync(scopeAbs, { recursive: true });
          writeFileSync(join(scopeAbs, "cgroup.events"), "populated 0\n");
          writeFileSync(join(scopeAbs, "cgroup.procs"), "");
          expect(inspectOwnedCgroup(pend, cgNs, cgNs)).toEqual({
            kind: "pending",
            pids: new Set(),
            path: scopeRel,
          });
          // Populated 1 without pids -> unknown
          writeFileSync(join(scopeAbs, "cgroup.events"), "populated 1\n");
          expect(inspectOwnedCgroup(pend, cgNs, cgNs).kind).toBe("unknown");
          // Live unmarked member -> pending with pids
          writeFileSync(join(scopeAbs, "cgroup.procs"), "42424\n");
          expect(inspectOwnedCgroup(pend, cgNs, cgNs)).toEqual({
            kind: "pending",
            pids: new Set([42424]),
            path: scopeRel,
          });
        });
        // Non-cgroup2 root -> unknown
        withEnv({ DRIVE_PR_CGROUP_ROOT: emptyRoot }, () => {
          expect(inspectOwnedCgroup(pend, cgNs, cgNs).kind).toBe("unknown");
        });

        // Dead-driver recheck table: never started, started & ended, live helper,
        // live token, unreadable doubt, host restarted.
        const procRoot = initFakeProc("pending-recheck");
        const basePass = {
          token: "pass-tok-1",
          reason: "a pass was running when its driver stopped",
          start: 100,
          ancestors: [process.pid, 1],
          cgroup: `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
          cgroupNamespace: cgNs,
          ownedCgroup: pend,
          active: true,
          seq: 1,
          namespace: pidNs,
        };
        rmSync(scopeAbs, { recursive: true, force: true });
        await withEnvAsync(
          { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: cgRoot },
          async () => {
            // 1. Never started (no pgid, no token, no scope) -> free
            expect(
              await pendingPassFault(deadRow({ pendingPass: basePass })),
            ).toBeNull();
            // 2. Started and ended (with pgid, no token, no pgid member, scope gone) -> free
            expect(
              await pendingPassFault(
                deadRow({ pendingPass: { ...basePass, pgid: 77777 } }),
              ),
            ).toBeNull();
            // 3. Live unmarked helper in expected scope -> blocked (unknown)
            mkdirSync(scopeAbs, { recursive: true });
            writeFileSync(join(scopeAbs, "cgroup.events"), "populated 1\n");
            writeFileSync(join(scopeAbs, "cgroup.procs"), "42424\n");
            addProcEntry(procRoot, 42424, {
              parent: 1,
              pgrp: 42424,
              ticks: 200,
              uid: OUR_UID,
              comm: "unmarked-helper",
              environ: "PATH=/usr/bin\0",
              cgroup: scopeRel,
            });
            expect(
              await pendingPassFault(deadRow({ pendingPass: basePass })),
            ).toContain("running in pass cgroup without pass token");
            // 4. Host restarted (boot_id changed) -> free even with live scope
            expect(
              await pendingPassFault(
                deadRow({ pendingPass: basePass }, "different-boot-id"),
              ),
            ).toBeNull();
            rmSync(scopeAbs, { recursive: true, force: true });
            rmSync(join(procRoot, "42424"), { recursive: true, force: true });
            // 5. Process carrying token before scope entry -> blocked
            addProcEntry(procRoot, 42425, {
              parent: 1,
              pgrp: 42425,
              ticks: 200,
              uid: OUR_UID,
              comm: "pre-entry",
              environ: `${PASS_TOKEN_VARIABLE}=pass-tok-1\0`,
              cgroup: basePass.cgroup,
            });
            expect(
              await pendingPassFault(deadRow({ pendingPass: basePass })),
            ).toContain("pid 42425");
            rmSync(join(procRoot, "42425"), { recursive: true, force: true });
            // 6. Any doubt: foreign unreadable process beside pending:true stays unknown
            addForeignDockerContainer(procRoot);
            expect(
              await pendingPassFault(deadRow({ pendingPass: basePass })),
            ).toContain("docker-worker");
          },
        );
      });
    });

    describe("Point 3: fallback precedence over older SQLite row and retention until committed", () => {
      const pidNs = linux ? readlinkSync("/proc/self/ns/pid") : "pid:[1]";
      const cgNs = linux ? readlinkSync("/proc/self/ns/cgroup") : "cgroup:[1]";

      it("honors a newer fallback over an older row, checks both when incomparable, fails closed on unreadable fallback, and keeps fallback until SQLite commits", async () => {
        const stateDir = makeScratch("jig-fb-precedence-");
        const { cgRoot, scopeRel } = initFakeCgroupTree("fb-scope", {
          createScope: false,
        });
        const procRoot = initFakeProc("fb-proc");
        addForeignDockerContainer(procRoot);
        const drive = driveDb(stateDir);
        const id = lockIdentity();
        const mkLock = (name: string, nonce: string): DriveLock => ({
          stateDir,
          name,
          what: name,
          nonce,
        });
        const locks = [
          mkLock("worktree", "wt-tok-1"),
          mkLock("pr-drive-999", "pr-tok-1"),
        ];
        const now = new Date().toISOString();
        const cols =
          "clone,name,token,pid,start,host,host_id,boot_id,platform,label,acquired_at,renewed_at,detail";
        const qs = "?,?,?,?,?,?,?,?,?,?,?,?,?";
        for (const l of locks) {
          const vals = [
            drive.clone,
            l.name,
            l.nonce ?? "",
            999_999,
            "1",
            id.host,
            id.hostId,
            id.bootId,
            process.platform,
            l.what,
            now,
            now,
            "{}",
          ];
          drive.db.run(`INSERT INTO locks (${cols}) VALUES (${qs})`, vals);
        }
        const pass = {
          token: "p-tok-fb",
          pgid: 88888,
          start: 100,
          ancestors: [process.pid, 1],
          cgroup: `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
          cgroupNamespace: cgNs,
          ownedCgroup: {
            mode: "scope",
            entered: false,
            path: scopeRel,
            pending: true,
          } as OwnedCgroup,
        };
        // Write 1 commits to SQLite (pending: true, seq N) -> no fallback file
        expect(rememberPendingPass(locks, pass, undefined, true)).toBe(true);
        const fbFile = join(stateDir, "pending-pass-pr-tok-1.json");
        expect(existsSync(fbFile)).toBe(false);

        // Break SQLite detail writes -> Write 2 (entered: true, seq N+1) goes to fallback
        const allowWrites = refuseWrites(stateDir, "locks", {}, ["detail"]);
        pass.ownedCgroup = {
          mode: "scope" as const,
          entered: true,
          path: scopeRel,
          pending: false,
        };
        expect(rememberPendingPass(locks, pass, undefined, true)).toBe(true);
        expect(existsSync(fbFile)).toBe(true);
        const row = readLockRow(drive, "pr-drive-999");
        if (!row) throw new Error("missing pr lock row");
        // Newer fallback (entered: true) beats older SQLite row (pending: true) and clears foreign Docker
        await withEnvAsync(
          { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: cgRoot },
          async () => {
            expect(await pendingPassFault(row, null, stateDir)).toBeNull();
            expect(await observedPendingPassClear(row, stateDir)).toBe(true);
          },
        );

        // Write 3 (retained fault, active=false, seq N+2) overwrites fallback; stays stricter than older SQLite row
        pass.ownedCgroup = {
          mode: "scope" as const,
          entered: false,
          path: scopeRel,
          fault: "witness torn",
        };
        expect(rememberPendingPass(locks, pass, "retained reason", false)).toBe(
          true,
        );
        expect(existsSync(fbFile)).toBe(true);
        expect(pendingPassMeta(row, stateDir)).toEqual({
          reason: "retained reason",
          active: false,
        });
        await withEnvAsync(
          { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: cgRoot },
          async () => {
            expect(await pendingPassFault(row, null, stateDir)).toContain(
              "witness torn",
            );
            expect(await observedPendingPassClear(row, stateDir)).toBe(false);
            const guard: DriveLock = {
              stateDir,
              name: "pr-drive-999",
              what: "PR",
            };
            expect(acquireObservedLock(guard, "pr-tok-1", row)).toBe(false);
            const listed = readLock(stateDir, "pr", "999");
            if (!listed) throw new Error("missing listed lock");
            expect(listed.pendingPass?.reason).toBe("retained reason");
            expect((await recheckPendingPass(listed))?.fault).toContain(
              "witness torn",
            );

            // Incomparable pair (different token in fallback): checks BOTH, stricter counts
            const otherFb = {
              token: "other-tok",
              reason: "other pass",
              namespace: pidNs,
              cgroupNamespace: cgNs,
              ownedCgroup: {
                mode: "scope" as const,
                entered: false,
                path: scopeRel,
                fault: "other fault",
              },
            };
            writeFileSync(fbFile, JSON.stringify(otherFb));
            expect(await pendingPassFault(row, null, stateDir)).toContain(
              "other fault",
            );
          },
        );

        // Unreadable fallback fails closed even while SQLite row is valid
        writeFileSync(fbFile, "{broken json");
        const badFb = await pendingPassFault(row, null, stateDir);
        expect(badFb).toContain("the retained pass identity is unreadable");
        expect(badFb).toContain(fbFile);
        expect(badFb).toContain("remove");
        expect(pendingPassMeta(row, stateDir).active).toBe(false);

        // Restore SQLite writes -> committing to SQLite removes the fallback file
        allowWrites();
        pass.ownedCgroup = {
          mode: "scope" as const,
          entered: true,
          path: scopeRel,
        };
        expect(rememberPendingPass(locks, pass, undefined, true)).toBe(true);
        expect(existsSync(fbFile)).toBe(false);
        expect(fallbackPendingPass({ stateDir, nonce: "pr-tok-1" })).toBeNull();

        // acquireAfterPendingPass cleans up dead acquisition's fallback using row.token
        const allow2 = refuseWrites(stateDir, "locks", {}, ["detail"]);
        expect(rememberPendingPass(locks, pass, "done", false)).toBe(true);
        expect(existsSync(fbFile)).toBe(true);
        allow2();
        await withEnvAsync(
          { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: cgRoot },
          async () => {
            const next: DriveLock = {
              stateDir,
              name: "pr-drive-999",
              what: "PR",
            };
            await acquireAfterPendingPass(next, "999");
            expect(existsSync(fbFile)).toBe(false);
          },
        );
      });
    });
  },
);
