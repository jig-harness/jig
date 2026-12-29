/**
 * drive-pr suite: Condition 1 fault table, --collect ENOENT rules, witness file
 * validation, moved-process handling under user@<uid>.service, user-service
 * opt-out, gate-tool lookup, Plan Test 6 fallback, and bounded hung-bus wait
 * (jig#2988 part 1).
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  inspectOwnedCgroup,
  preparePassCgroup,
  verifyWitnessFile,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-cgroup.ts";
import { PASS_TOKEN_VARIABLE } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts";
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
  "Linux per-pass systemd scope faults and fallbacks (jig#2988 part 1)",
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
  },
);
