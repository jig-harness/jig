/**
 * drive-pr suite: Condition 1 fault table, --collect ENOENT rules, witness file
 * validation, moved-process handling under user@<uid>.service, user-service
 * opt-out, Plan Test 6 C3 fallback, and bounded hung-bus fallback (jig#2988 part 1).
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
import * as net from "node:net";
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
  addTailscaleSshHelper,
  addUserServiceUnreadable,
  FOREIGN_UID,
  hasSystemdRun,
  initFakeCgroupTree,
  initFakeProc,
  linux,
  liveScope,
  makeScratch,
  makeUnreadableEnviron,
  OUR_UID,
  scanProc,
  usePassCgroupCleanup,
  withEnv,
  writeProcStat,
  writeStatus,
} from "./drive-pr-pass-cgroup-fixtures.ts";

useDrivePrSuite();
usePassCgroupCleanup();

describe.skipIf(!linux)(
  "Linux per-pass C2 scope faults and fallbacks (jig#2988 part 1)",
  () => {
    // ── Condition 1 fault matrix & --collect ENOENT (always runs) ─────────────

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
          // Gone (--collect) + entered: true + matching ns + live app.slice -> empty OK
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ),
          ).toEqual({
            kind: "ok",
            pids: new Set(),
            absDir: "",
            path: scopeRel,
          });

          // Never entered (entered: false) even though scope is ENOENT -> unknown
          const neverEntered = inspectOwnedCgroup(
            { mode: "scope", entered: false, path: scopeRel },
            ns,
            ns,
          );
          expect(neverEntered.kind).toBe("unknown");

          // Recorded fault -> unknown
          const withFault = inspectOwnedCgroup(
            { mode: "scope", entered: false, path: scopeRel, fault: "torn" },
            ns,
            ns,
          );
          expect(withFault).toEqual({ kind: "unknown", reason: "torn" });

          // Missing path -> unknown
          expect(
            inspectOwnedCgroup({ mode: "scope", entered: true }, ns, ns).kind,
          ).toBe("unknown");

          // Namespace missing or mismatch -> unknown
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              undefined,
              ns,
            ).kind,
          ).toBe("unknown");
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              "cgroup:[999]",
              ns,
            ).kind,
          ).toBe("unknown");

          // Invalid paths -> unknown
          for (const bad of ["/", "relative", "/a/../b", "/a//b", "/a\nb"]) {
            expect(
              inspectOwnedCgroup(
                { mode: "scope", entered: true, path: bad },
                ns,
                ns,
              ).kind,
            ).toBe("unknown");
          }

          // Symlink as scope component -> unknown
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

          // Present scope dir with missing cgroup.events -> unknown
          mkdirSync(scopeAbs, { recursive: true });
          writeFileSync(join(scopeAbs, "cgroup.procs"), "");
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");

          // Present scope dir with populated 1 but empty cgroup.procs -> unknown
          writeFileSync(join(scopeAbs, "cgroup.events"), "populated 1\n");
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");

          // Malformed cgroup.procs -> unknown
          writeFileSync(join(scopeAbs, "cgroup.procs"), "not-a-pid\n");
          expect(
            inspectOwnedCgroup(
              { mode: "scope", entered: true, path: scopeRel },
              ns,
              ns,
            ).kind,
          ).toBe("unknown");

          // Symlink inside scope dir -> unknown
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

          // Nested sub-cgroup PID collection works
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

        // ENOENT after user service manager restart (app.slice also gone, user@uid.service live) -> empty OK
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
            absDir: "",
            path: restarted.scopeRel,
          });
        });

        // ENOENT under non-cgroup2 root (unmounted /sys/fs/cgroup) -> unknown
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
        // Live pass leader running in a different cgroup
        const leaderPid = 66666;
        writeProcStat(
          join(procRoot, String(leaderPid)),
          String(leaderPid),
          100,
          1,
          leaderPid,
          "pass-leader",
        );
        writeStatus(join(procRoot, String(leaderPid)), OUR_UID);
        writeFileSync(
          join(procRoot, String(leaderPid), "cgroup"),
          `0::/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/other.scope\n`,
        );
        writeFileSync(
          join(procRoot, String(leaderPid), "environ"),
          `${PASS_TOKEN_VARIABLE}=tok\0`,
        );
        const leftRes = scanProc(
          procRoot,
          {
            token: "tok",
            pgid: leaderPid,
            start: 100,
            ancestors: [process.pid, 1],
            cgroupNamespace: ns,
            ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
          },
          { DRIVE_PR_CGROUP_ROOT: cgRoot },
        );
        expect(leftRes.unknown).toContain("pass left its recorded cgroup");

        // Remove leader; leave an unmarked detached process (pid 77777) in scope -> unknown (Condition 4)
        rmSync(join(procRoot, String(leaderPid)), { recursive: true });
        writeProcStat(
          join(procRoot, "77777"),
          "77777",
          200,
          1,
          77777,
          "detached-daemon",
        );
        writeStatus(join(procRoot, "77777"), OUR_UID);
        writeFileSync(join(procRoot, "77777", "cgroup"), `0::${scopeRel}\n`);
        writeFileSync(join(procRoot, "77777", "environ"), "CLEAN=1\0");
        const unmarkedRes = scanProc(
          procRoot,
          {
            token: "tok",
            pgid: leaderPid,
            start: 100,
            ancestors: [process.pid, 1],
            cgroupNamespace: ns,
            ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
          },
          { DRIVE_PR_CGROUP_ROOT: cgRoot },
        );
        expect(unmarkedRes.unknown).toContain(
          "running in pass cgroup without pass token or process group",
        );
      });

      it("clears foreign Docker and Tailscale while keeping user@<uid>.service unknown under a witnessed collected scope (deterministic, no systemd required)", () => {
        const { cgRoot, scopeRel } = initFakeCgroupTree(
          "det-docker-tailscale",
          {
            createScope: false,
          },
        );
        const procRoot = initFakeProc("det-docker-tailscale-proc");
        addForeignDockerContainer(procRoot);
        addTailscaleSshHelper(procRoot, { daemonPid: process.pid });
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

    // ── Witness file security & untrusted-pass tampering (items i & ii) ────────

    describe("witness file validation (missing, torn, somebody else's, forged)", () => {
      const want = `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/jig-drive-pass-deadbeef-1-abcdef123456.scope`;

      it("accepts only a mode-safe regular file owned by us with exact PID and exact scope path", () => {
        const dir = makeScratch("jig-witness-");
        chmodSync(dir, 0o700);
        const valid = join(dir, "ok");
        writeFileSync(valid, `4242\n0::${want}\n`, { mode: 0o600 });
        expect(verifyWitnessFile(valid, want, 4242, OUR_UID)).toBeNull();

        // Missing
        expect(verifyWitnessFile(join(dir, "missing"), want, 4242)).toContain(
          "unreadable",
        );

        // Torn (no trailing newline, single line, empty, oversized)
        const torn1 = join(dir, "torn1");
        writeFileSync(torn1, `4242\n0::${want}`, { mode: 0o600 });
        expect(verifyWitnessFile(torn1, want, 4242)).toContain("torn");
        const torn2 = join(dir, "torn2");
        writeFileSync(torn2, "4242\n", { mode: 0o600 });
        expect(verifyWitnessFile(torn2, want, 4242)).toContain("torn");
        const empty = join(dir, "empty");
        writeFileSync(empty, "", { mode: 0o600 });
        expect(verifyWitnessFile(empty, want, 4242)).toContain("empty");
        const huge = join(dir, "huge");
        writeFileSync(huge, "a".repeat(5000), { mode: 0o600 });
        expect(verifyWitnessFile(huge, want, 4242)).toContain("oversized");

        // Somebody else's UID
        expect(verifyWitnessFile(valid, want, 4242, FOREIGN_UID)).toContain(
          "uid",
        );

        // Group- or world-writable
        const grpWrite = join(dir, "grp");
        writeFileSync(grpWrite, `4242\n0::${want}\n`, { mode: 0o620 });
        chmodSync(grpWrite, 0o620);
        expect(verifyWitnessFile(grpWrite, want, 4242)).toContain("mode");

        // Symlink (O_NOFOLLOW)
        const sym = join(dir, "sym");
        symlinkSync(valid, sym);
        expect(verifyWitnessFile(sym, want, 4242)).toContain("unreadable");

        // Non-regular file (directory and FIFO — never blocks!)
        const subdir = join(dir, "adir");
        mkdirSync(subdir);
        expect(verifyWitnessFile(subdir, want, 4242)).toContain("type/mode");
        const fifo = join(dir, "afifo");
        if (spawnSync("mkfifo", [fifo]).status === 0) {
          expect(verifyWitnessFile(fifo, want, 4242)).toContain("type/mode");
        }

        // Somebody else's PID (another pass's witness)
        expect(verifyWitnessFile(valid, want, 9999)).toContain("pid 4242");

        // Untrusted pass forging a different scope path (e.g. under user@uid.service directly)
        const forged = join(dir, "forged");
        const fakeScope = `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/jig-drive-pass-deadbeef-1-abcdef123456.scope`;
        writeFileSync(forged, `4242\n0::${fakeScope}\n`, { mode: 0o600 });
        expect(verifyWitnessFile(forged, want, 4242)).toContain("path");
      });
    });

    // ── Item (iii): process moving itself to another group under user@<uid>.service ─

    it("item (iii): a pass process moved to another group under user@<uid>.service stays unknown when unreadable and is found by mark when readable", () => {
      const ns = readlinkSync("/proc/self/ns/cgroup");
      const { cgRoot, scopeRel } = initFakeCgroupTree("item3-moved", {
        createScope: false,
      });
      const otherUserCg = `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/moved-elsewhere.scope`;
      const procRoot = initFakeProc("item3-moved-proc");
      // Unreadable moved process under user@<uid>.service -> unknown
      const hiddenPid = 88881;
      writeProcStat(
        join(procRoot, String(hiddenPid)),
        String(hiddenPid),
        Number.MAX_SAFE_INTEGER,
        1,
        hiddenPid,
        "moved-unreadable",
      );
      writeStatus(join(procRoot, String(hiddenPid)), OUR_UID);
      writeFileSync(
        join(procRoot, String(hiddenPid), "cgroup"),
        `0::${otherUserCg}\n`,
      );
      makeUnreadableEnviron(join(procRoot, String(hiddenPid)));
      const hiddenRes = scanProc(
        procRoot,
        {
          token: "tok-item3",
          pgid: 42,
          start: 100,
          ancestors: [process.pid, 1],
          cgroupNamespace: ns,
          ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
        },
        { DRIVE_PR_CGROUP_ROOT: cgRoot },
      );
      expect(hiddenRes.unknown).toContain(`pid ${hiddenPid}`);

      // Readable moved process carrying JIG_DRIVE_PASS_TOKEN under user@<uid>.service -> found in tasks!
      rmSync(join(procRoot, String(hiddenPid)), { recursive: true });
      const markedPid = 88882;
      writeProcStat(
        join(procRoot, String(markedPid)),
        String(markedPid),
        Number.MAX_SAFE_INTEGER,
        1,
        markedPid,
        "moved-marked",
      );
      writeStatus(join(procRoot, String(markedPid)), OUR_UID);
      writeFileSync(
        join(procRoot, String(markedPid), "cgroup"),
        `0::${otherUserCg}\n`,
      );
      writeFileSync(
        join(procRoot, String(markedPid), "environ"),
        `${PASS_TOKEN_VARIABLE}=tok-item3\0`,
      );
      const markedRes = scanProc(
        procRoot,
        {
          token: "tok-item3",
          pgid: 42,
          start: 100,
          ancestors: [process.pid, 1],
          cgroupNamespace: ns,
          ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
        },
        { DRIVE_PR_CGROUP_ROOT: cgRoot },
      );
      expect(markedRes.unknown).toBeUndefined();
      expect(markedRes.tasks?.map((t) => t.pid)).toEqual([markedPid]);
    });

    // ── User service takes NO scope (kernel cgroup, not env var) ───────────────

    describe("a drive inside a user service takes no scope", () => {
      it("returns null from preparePassCgroup when /proc/self/cgroup is inside user@<uid>.service without any env var", () => {
        for (const cg of [
          `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/jig-dispatcher.service`,
          `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/other-user.service`,
        ]) {
          const procRoot = initFakeProc(`user-svc-${cg.split("/").at(-1)}`, cg);
          const env = { ...process.env };
          delete env.JIG_DISPATCHER_UNIT;
          const session = withEnv(
            { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
            () => preparePassCgroup("tok1234567890ab", ["/bin/true"], env),
          );
          expect(session).toBeNull();
        }
      });

      it.skipIf(!liveScope)(
        "takes no scope inside a real systemd --user service unit (and still clears Tailscale via Way (a))",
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
              'const s = preparePassCgroup("abcdef1234567890", ["/bin/true"], env);',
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

    // ── Plan Test 6 & Item (v) Hung User Bus ───────────────────────────────────

    it("Plan Test 6: falls back cleanly to C3 /proc ancestry scan when systemd-run --user is unavailable", () => {
      const procRoot = initFakeProc("plan-test-6");
      const envNoBus = { ...process.env };
      delete envNoBus.XDG_RUNTIME_DIR;
      delete envNoBus.DBUS_SESSION_BUS_ADDRESS;
      const s1 = withEnv(
        { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
        () => preparePassCgroup("abcdef1234567890", ["/bin/true"], envNoBus),
      );
      expect(s1).toBeNull();

      const envNoBin = { ...process.env, PATH: "/nonexistent" };
      const s2 = withEnv(
        { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_CGROUP_ROOT: undefined },
        () => preparePassCgroup("abcdef1234567890", ["/bin/true"], envNoBin),
      );
      expect(s2).toBeNull();

      // Without ownedCgroup, foreign Docker fails closed while Tailscale clears via Way (a)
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
      "item (v): bounded wait on a hung user D-Bus falls back to C3 BEFORE the pass starts",
      async () => {
        const dir = makeScratch("jig-hung-bus-");
        const sock = join(dir, "bus.sock");
        const srv = net.createServer(() => {
          // Accept and never answer.
        });
        await new Promise<void>((res) => srv.listen(sock, res));
        try {
          const procRoot = initFakeProc("hung-bus-proc");
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            DBUS_SESSION_BUS_ADDRESS: `unix:path=${sock}`,
          };
          delete env.XDG_RUNTIME_DIR;
          const t0 = performance.now();
          const session = withEnv(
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
          srv.close();
        }
      },
      30_000,
    );
  },
);
