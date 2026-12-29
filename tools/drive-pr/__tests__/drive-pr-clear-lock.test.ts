/**
 * drive-pr suite: old-record renewed_at expiry, non-expiring foreign locks,
 * rememberPendingPass lost-lock takeover without fallback, drives.ts --clear-lock,
 * and start refusal messages naming --clear-lock (foreign host & limit 0).
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { heartbeatStaleMs } from "../../../packages/harness/src/skills/drive-pr/lib/claim.ts";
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
  pendingPassFault,
  rememberPendingPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pending-pass-record.ts";
import { driverRuntime } from "../../../packages/harness/src/skills/drive-pr/lib/driver/runtime.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import {
  type LockRow,
  readLockRow,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/lock.ts";
import { lockIdentity } from "../../../plugin/shared/liveness.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import {
  DRIVE_PACING_ENV,
  refuseWrites,
  runDriveIn,
} from "./drive-loop-harness.ts";
import {
  binDir,
  gitCleanEnv,
  SCRIPTS,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  addProcEntry,
  initFakeCgroupTree,
  initFakeProc,
  linux,
  makeScratch,
  OUR_UID,
  usePassCgroupCleanup,
  work,
} from "./drive-pr-pass-cgroup-fixtures.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();
usePassCgroupCleanup();

const isoAgo = (ms: number) => isoFromMs(currentMs() - ms);
const pidNs = linux ? readlinkSync("/proc/self/ns/pid") : "pid:[1]";
const cgNs = linux ? readlinkSync("/proc/self/ns/cgroup") : "cgroup:[1]";
const STORE_PATH = join(
  process.cwd(),
  "packages/harness/src/skills/drive-pr/lib/state/store.ts",
);

function worktreeLockFor(cwd: string): string {
  const p = spawnSync(
    process.execPath,
    [
      "-e",
      `import { worktreeLockName } from ${JSON.stringify(STORE_PATH)}; console.log(await worktreeLockName());`,
    ],
    { cwd, encoding: "utf8" },
  );
  return p.stdout.trim();
}

function plantRow(
  stateDir: string,
  name: string,
  token: string,
  fields: Partial<LockRow> = {},
): LockRow {
  const me = lockIdentity();
  const row: LockRow = {
    name,
    label: "drive.ts",
    token,
    pid: 999_999,
    host_id: me.hostId,
    host: me.host,
    boot_id: me.bootId,
    start: "1",
    platform: process.platform,
    detail: JSON.stringify({
      pr: "999",
      worktree: "/tmp/wt",
      log: "/tmp/log",
      started: isoAgo(180 * 60_000),
      account: {
        account: null,
        vendor: null,
        provenance: "test",
        reason: "test",
      },
    }),
    acquired_at: isoAgo(180 * 60_000),
    renewed_at: isoAgo(10 * 60_000),
    ...fields,
  };
  const drive = driveDb(stateDir);
  drive.db.run(
    `INSERT OR REPLACE INTO locks (clone, name, token, label, pid, host_id, host, boot_id, start, platform, detail, acquired_at, renewed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      drive.clone,
      row.name,
      row.token,
      row.label,
      row.pid,
      row.host_id,
      row.host,
      row.boot_id,
      row.start,
      row.platform,
      row.detail,
      row.acquired_at,
      row.renewed_at,
    ],
  );
  return row;
}

function runDrivesCli(
  args: string[],
  cwd: string,
  stateDir: string,
  extraEnv: Record<string, string> = {},
) {
  const p = spawnSync(process.execPath, [join(SCRIPTS, "drives.ts"), ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...gitCleanEnv(),
      PATH: `${binDir}:${process.env.PATH}`,
      DRIVE_PR_STATE_DIR: stateDir,
      ...DRIVE_PACING_ENV,
      ...extraEnv,
    },
  });
  return {
    code: p.status ?? 1,
    stdout: p.stdout ?? "",
    stderr: p.stderr ?? "",
  };
}

function spawnDrivesCli(
  args: string[],
  cwd: string,
  stateDir: string,
  extraEnv: Record<string, string> = {},
) {
  const p = Bun.spawn([process.execPath, join(SCRIPTS, "drives.ts"), ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...gitCleanEnv(),
      PATH: `${binDir}:${process.env.PATH}`,
      DRIVE_PR_STATE_DIR: stateDir,
      ...DRIVE_PACING_ENV,
      ...extraEnv,
    },
  });
  return Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]).then(([stdout, stderr, code]) => ({ code, stdout, stderr }));
}

describe("Old-record renewed_at expiry and non-expiring foreign records", () => {
  it("counts an old record without uptimeSec from renewed_at, falling back to acquired_at only when missing", async () => {
    const stateDir = makeScratch("jig-old-rec-");
    const me = lockIdentity();
    const oldPass = {
      token: "old-pass-tok",
      reason: "a pass was running when its driver stopped",
      start: 100,
      namespace: "pid:[4026539999]",
    };
    const baseRow: LockRow = {
      name: "pr-drive-999",
      label: "drive.ts",
      token: "tok-old-1",
      pid: 999_999,
      host_id: me.hostId,
      host: me.host,
      boot_id: me.bootId,
      start: "1",
      platform: process.platform,
      acquired_at: isoAgo(180 * 60_000),
      renewed_at: isoAgo(2 * 60_000),
      detail: JSON.stringify({ pendingPass: oldPass }),
    };
    const freshRenew = await pendingPassFault(baseRow, null, stateDir);
    expect(freshRenew).not.toBeNull();
    expect(freshRenew).toContain("clears automatically at ");

    expect(
      await pendingPassFault(
        { ...baseRow, renewed_at: isoAgo(105 * 60_000) },
        null,
        stateDir,
      ),
    ).toBeNull();

    expect(
      await pendingPassFault({ ...baseRow, renewed_at: "" }, null, stateDir),
    ).toBeNull();
    expect(
      await pendingPassFault(
        { ...baseRow, renewed_at: "", acquired_at: isoAgo(10 * 60_000) },
        null,
        stateDir,
      ),
    ).not.toBeNull();
  });

  it("never expires a foreign host/PID-namespace record and prints --clear-lock", async () => {
    const stateDir = makeScratch("jig-foreign-noexp-");
    const me = lockIdentity();
    const pass = {
      token: "foreign-pass-tok",
      reason: "a pass was running when its driver stopped",
      start: 100,
      namespace: "pid:[4026539999]",
      uptimeSec: 1000,
      limitSec: 60,
      active: true,
      seq: 1,
    };
    for (const bootId of [me.bootId, "00000000-0000-4000-8000-000000000099"]) {
      const foreignRow: LockRow = {
        name: "pr-drive-999",
        label: "drive.ts",
        token: "tok-for-1",
        pid: 42,
        host_id: "foreign-host-id",
        host: "computer-a",
        boot_id: bootId,
        start: "1",
        platform: process.platform,
        acquired_at: isoAgo(48 * 3600_000),
        renewed_at: isoAgo(48 * 3600_000),
        detail: JSON.stringify({ pendingPass: pass }),
      };
      const fault = await pendingPassFault(foreignRow, null, stateDir, 500_000);
      expect(fault).not.toBeNull();
      expect(fault).toContain("another host or platform");
      expect(fault).toContain("computer-a");
      expect(fault).toContain("drives.ts --clear-lock 999");
      expect(fault).toContain(
        "only when that driver has ended or that computer is off",
      );
      expect(fault).not.toContain("clears automatically at");
      expect(fault).not.toContain("restart the host");
    }
  });
});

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
    let threwCode: number | null = null;
    try {
      await runRoundPass(
        prepared,
        {
          round: 1,
          pending: { token: "tok-nospawn", pgid: undefined, start: undefined },
          locks: [l1, l2],
        },
        { cwd: tree },
      );
    } catch (error: unknown) {
      threwCode =
        typeof error === "object" && error !== null && "code" in error
          ? Number((error as { code: unknown }).code)
          : -1;
    }
    expect(threwCode).toBe(11);
    expect(existsSync(ran)).toBe(false);
    expect(driverRuntime.compromised).toBe("PR");
    expect(existsSync(join(stateDir, `pending-pass-${t1}.json`))).toBe(false);
    expect(existsSync(join(stateDir, `pending-pass-${t2}.json`))).toBe(false);
    driverRuntime.compromised = "";
  });
});

describe.skipIf(!linux)("drives.ts --clear-lock and start refusals", () => {
  it("validates CLI arguments and mutual exclusion", () => {
    const tree = trackedTree("cl-args");
    const { stateDir } = writeFixture(work, tree);
    expect(runDrivesCli(["--clear-lock"], tree, stateDir).code).toBe(2);
    expect(runDrivesCli(["--clear-lock", "abc"], tree, stateDir).code).toBe(2);
    expect(
      runDrivesCli(["--clear-lock", "999", "--stop", "999"], tree, stateDir)
        .code,
    ).toBe(2);
    expect(
      runDrivesCli(["--clear-lock", "999", "--json"], tree, stateDir).code,
    ).toBe(2);
    expect(
      runDrivesCli(["--clear-lock", "999", "--here"], tree, stateDir).code,
    ).toBe(2);
    expect(
      runDrivesCli(["--clear-lock", "999", "--doctor"], tree, stateDir).code,
    ).toBe(2);
    const empty = runDrivesCli(["--clear-lock", "999"], tree, stateDir);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain("no drive lock for PR #999");
  });

  it("refuses live or sleeping same-namespace driver, fresh foreign heartbeat (with until time), and running pass/scope", async () => {
    const tree = trackedTree("cl-refuse");
    const { stateDir } = writeFixture(work, tree);
    const me = lockIdentity();

    plantRow(stateDir, "pr-drive-999", "tok-live-1", {
      pid: process.pid,
      start: me.start,
      renewed_at: isoAgo(heartbeatStaleMs() * 2),
    });
    const rLive = runDrivesCli(["--clear-lock", "999"], tree, stateDir);
    expect(rLive.code).toBe(1);
    expect(rLive.stderr).toContain("live driver");
    expect(readLockRow(driveDb(stateDir), "pr-drive-999")?.token).toBe(
      "tok-live-1",
    );

    const sleeper = Bun.spawn(["sleep", "30"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      process.kill(sleeper.pid, "SIGSTOP");
      plantRow(stateDir, "pr-drive-999", "tok-sleep-1", {
        pid: sleeper.pid,
        start: "",
        renewed_at: isoAgo(60_000),
      });
      const rSleep = runDrivesCli(["--clear-lock", "999"], tree, stateDir);
      expect(rSleep.code).toBe(1);
      expect(readLockRow(driveDb(stateDir), "pr-drive-999")?.token).toBe(
        "tok-sleep-1",
      );
    } finally {
      try {
        process.kill(sleeper.pid, "SIGCONT");
      } catch {
        // already exited
      }
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // already exited
      }
      await sleeper.exited;
    }

    plantRow(stateDir, "pr-drive-999", "tok-for-fresh", {
      host: "computer-a",
      host_id: "foreign-a",
      boot_id: "00000000-0000-4000-8000-00000000000a",
      renewed_at: isoAgo(60_000),
    });
    const rFresh = runDrivesCli(["--clear-lock", "999"], tree, stateDir);
    expect(rFresh.code).toBe(1);
    expect(rFresh.stderr).toContain("computer-a");
    expect(rFresh.stderr).toMatch(/until \d{4}-\d{2}-\d{2}T/);
    expect(readLockRow(driveDb(stateDir), "pr-drive-999")?.token).toBe(
      "tok-for-fresh",
    );

    const procRoot = initFakeProc("cl-run-proc");
    const { cgRoot, scopeRel, scopeAbs } = initFakeCgroupTree("cl-run-cg", {
      createScope: true,
    });
    addProcEntry(procRoot, 46001, {
      parent: 1,
      pgrp: 46001,
      ticks: 200,
      uid: OUR_UID,
      comm: "live-agent",
      environ: `${PASS_TOKEN_VARIABLE}=tok-running-pass\0`,
      cgroup: `/user.slice/user-${OUR_UID}.slice/session-c1.scope`,
    });
    plantRow(stateDir, "pr-drive-999", "tok-pass-live", {
      detail: JSON.stringify({
        pr: "999",
        worktree: tree,
        log: "/tmp/l",
        started: isoAgo(60_000),
        account: { account: null, vendor: null, provenance: "t", reason: "t" },
        pendingPass: {
          token: "tok-running-pass",
          reason: "active",
          start: 100,
          namespace: pidNs,
          cgroupNamespace: cgNs,
          uptimeSec: 1000,
          limitSec: 0,
          active: true,
          seq: 1,
        },
      }),
    });
    const rPassLive = runDrivesCli(["--clear-lock", "999"], tree, stateDir, {
      DRIVE_PR_PROC_ROOT: procRoot,
      DRIVE_PR_CGROUP_ROOT: cgRoot,
    });
    expect(rPassLive.code).toBe(1);
    expect(rPassLive.stderr).toContain("running pass");
    expect(readLockRow(driveDb(stateDir), "pr-drive-999")?.token).toBe(
      "tok-pass-live",
    );
    rmSync(join(procRoot, "46001"), { recursive: true, force: true });

    writeFileSync(join(scopeAbs, "cgroup.events"), "populated 1\n");
    writeFileSync(join(scopeAbs, "cgroup.procs"), "46002\n");
    plantRow(stateDir, "pr-drive-999", "tok-for-scope", {
      host: "computer-a",
      host_id: "foreign-a",
      boot_id: me.bootId,
      renewed_at: isoAgo(48 * 3600_000),
      detail: JSON.stringify({
        pr: "999",
        worktree: tree,
        log: "/tmp/l",
        started: isoAgo(48 * 3600_000),
        account: { account: null, vendor: null, provenance: "t", reason: "t" },
        pendingPass: {
          token: "tok-scope-helper",
          reason: "active",
          start: 100,
          namespace: "pid:[4026539999]",
          cgroupNamespace: cgNs,
          ownedCgroup: { mode: "scope", entered: true, path: scopeRel },
          uptimeSec: 1000,
          limitSec: 0,
          active: true,
          seq: 1,
        },
      }),
    });
    const rScopeLive = runDrivesCli(["--clear-lock", "999"], tree, stateDir, {
      DRIVE_PR_PROC_ROOT: procRoot,
      DRIVE_PR_CGROUP_ROOT: cgRoot,
    });
    expect(rScopeLive.code).toBe(1);
    expect(rScopeLive.stderr).toContain("running pass");
    expect(readLockRow(driveDb(stateDir), "pr-drive-999")?.token).toBe(
      "tok-for-scope",
    );
  });

  it("clears stale foreign lock + fallback only after DB delete, spares other PRs and other unreadable worktrees, prints lock names", () => {
    const tree = trackedTree("cl-scope-clear");
    const { stateDir } = writeFixture(work, tree);
    const treeWt = worktreeLockFor(tree);

    plantRow(stateDir, "pr-drive-888", "tok-888", {
      host: "computer-a",
      host_id: "foreign-a",
      renewed_at: isoAgo(48 * 3600_000),
      detail: JSON.stringify({
        pr: "888",
        worktree: "/tmp/other-wt",
        log: "/tmp/l",
        started: isoAgo(48 * 3600_000),
        account: { account: null, vendor: null, provenance: "t", reason: "t" },
      }),
    });
    plantRow(stateDir, "pr-drive-worktree-aaaaaaaaaaaaaaaa", "tok-wt-888", {
      host: "computer-a",
      host_id: "foreign-a",
      renewed_at: isoAgo(48 * 3600_000),
      detail: JSON.stringify({
        pr: "888",
        worktree: "/tmp/other-wt",
        log: "/tmp/l",
        started: isoAgo(48 * 3600_000),
        account: { account: null, vendor: null, provenance: "t", reason: "t" },
      }),
    });
    plantRow(
      stateDir,
      "pr-drive-worktree-bbbbbbbbbbbbbbbb",
      "tok-wt-other-bad",
      {
        host: "computer-a",
        host_id: "foreign-a",
        renewed_at: isoAgo(48 * 3600_000),
        detail: "{corrupt-other-wt",
      },
    );

    plantRow(stateDir, "pr-drive-999", "tok-999-bad", {
      host: "computer-a",
      host_id: "foreign-a",
      renewed_at: isoAgo(48 * 3600_000),
      detail: "{corrupt-pr-999",
    });
    plantRow(stateDir, treeWt, "tok-wt-here-bad", {
      host: "computer-a",
      host_id: "foreign-a",
      renewed_at: isoAgo(48 * 3600_000),
      detail: "{corrupt-here-wt",
    });
    const fbPr = join(stateDir, "pending-pass-tok-999-bad.json");
    const fbWt = join(stateDir, "pending-pass-tok-wt-here-bad.json");
    writeFileSync(fbPr, '{"half');
    writeFileSync(fbWt, '{"half');

    const drive = driveDb(stateDir);
    drive.db.run(
      "CREATE TRIGGER block_del_lock BEFORE DELETE ON locks BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    );
    const rBlocked = runDrivesCli(["--clear-lock", "999"], tree, stateDir);
    expect(rBlocked.code).not.toBe(0);
    expect(existsSync(fbPr)).toBe(true);
    expect(existsSync(fbWt)).toBe(true);
    expect(readLockRow(drive, "pr-drive-999")).not.toBeNull();
    drive.db.run("DROP TRIGGER block_del_lock");

    const rOk = runDrivesCli(["--clear-lock", "999"], tree, stateDir);
    expect(rOk.code).toBe(0);
    expect(rOk.stdout).toContain("pr-drive-999");
    expect(rOk.stdout).toContain(treeWt);
    expect(readLockRow(drive, "pr-drive-999")).toBeNull();
    expect(readLockRow(drive, treeWt)).toBeNull();
    expect(existsSync(fbPr)).toBe(false);
    expect(existsSync(fbWt)).toBe(false);
    expect(readLockRow(drive, "pr-drive-888")?.token).toBe("tok-888");
    expect(
      readLockRow(drive, "pr-drive-worktree-aaaaaaaaaaaaaaaa")?.token,
    ).toBe("tok-wt-888");
    expect(
      readLockRow(drive, "pr-drive-worktree-bbbbbbbbbbbbbbbb")?.token,
    ).toBe("tok-wt-other-bad");
  });

  it("handles two --clear-lock at once and lets exactly ONE new drive start after clearing", async () => {
    const tree = trackedTree("cl-race");
    const { dir, stateDir } = writeFixture(work, tree);
    const treeWt = worktreeLockFor(tree);
    const stale = isoAgo(48 * 3600_000);
    plantRow(stateDir, "pr-drive-999", "tok-race-pr", {
      host: "computer-a",
      host_id: "foreign-a",
      renewed_at: stale,
    });
    plantRow(stateDir, treeWt, "tok-race-wt", {
      host: "computer-a",
      host_id: "foreign-a",
      renewed_at: stale,
    });
    writeFileSync(
      join(stateDir, "pending-pass-tok-race-pr.json"),
      '{"token":"x","reason":"r"}',
    );
    writeFileSync(
      join(stateDir, "pending-pass-tok-race-wt.json"),
      '{"token":"x","reason":"r"}',
    );

    const log = join(dir, "agents.log");
    const agent = join(dir, "agent-999.ts");
    writeFileSync(
      agent,
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, "AGENT " + process.pid + "\\n"); await Bun.sleep(600);`,
    );
    const args = [
      "--no-head-sync",
      "--max-rounds",
      "1",
      "--",
      process.execPath,
      agent,
    ];
    const refused = await runDriveIn(dir, stateDir, args, tree);
    expectSpawnExit({ ...refused, stdout: null }, 11);
    expect(refused.stderr).toContain("computer-a");
    expect(refused.stderr).toContain("since ");
    expect(refused.stderr).toContain("drives.ts --clear-lock 999");
    expect(refused.stderr).toContain(
      "only when that driver has ended or that computer is off",
    );
    expect(refused.stderr).not.toContain("run drives.ts --stop");
    expect(existsSync(log)).toBe(false);

    const [c1, c2] = await Promise.all([
      spawnDrivesCli(["--clear-lock", "999"], tree, stateDir),
      spawnDrivesCli(["--clear-lock", "999"], tree, stateDir),
    ]);
    expect([c1.code, c2.code]).toEqual([0, 0]);
    expect(
      [c1.stdout, c2.stdout].filter((s) => s.includes("cleared ")).length,
    ).toBe(1);
    expect(readLockRow(driveDb(stateDir), "pr-drive-999")).toBeNull();
    expect(readLockRow(driveDb(stateDir), treeWt)).toBeNull();
    expect(existsSync(join(stateDir, "pending-pass-tok-race-pr.json"))).toBe(
      false,
    );

    const [d1, d2] = await Promise.all([
      runDriveIn(dir, stateDir, args, tree),
      runDriveIn(dir, stateDir, args, tree),
    ]);
    const codes = [d1.exitCode, d2.exitCode].sort((a, b) => a - b);
    expect(codes.filter((c) => c === 11).length).toBe(1);
    const started = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(started.length).toBe(1);
  }, 60_000);

  it("limit 0 start refusal prints host, since, and --clear-lock 999, which then frees the lock", async () => {
    const tree = trackedTree("cl-lim0");
    const { dir, stateDir } = writeFixture(work, tree);
    const treeWt = worktreeLockFor(tree);
    const detail = JSON.stringify({
      pr: "999",
      worktree: tree,
      log: "/tmp/l",
      started: isoAgo(30 * 60_000),
      account: { account: null, vendor: null, provenance: "t", reason: "t" },
      pendingPass: {
        token: "tok-lim0",
        reason: "a pass was running when its driver stopped",
        start: 100,
        namespace: "pid:[4026539999]",
        uptimeSec: 1000,
        limitSec: 0,
        active: true,
        seq: 1,
      },
    });
    plantRow(stateDir, "pr-drive-999", "tok-lim0-pr", { detail });
    plantRow(stateDir, treeWt, "tok-lim0-wt", { detail });

    const ran = join(dir, "ran");
    const args = [
      "--no-head-sync",
      "--max-rounds",
      "1",
      "--",
      "sh",
      "-c",
      `: pass for 999; echo ran > '${ran}'`,
    ];
    const refused = await runDriveIn(dir, stateDir, args, tree);
    expectSpawnExit({ ...refused, stdout: null }, 11);
    expect(refused.stderr).toContain("pass deadline disabled");
    expect(refused.stderr).toContain("since ");
    expect(refused.stderr).toContain("drives.ts --clear-lock 999");
    expect(refused.stderr).toContain(
      "only when that driver has ended or that computer is off",
    );
    expect(existsSync(ran)).toBe(false);

    const cleared = runDrivesCli(["--clear-lock", "999"], tree, stateDir);
    expect(cleared.code).toBe(0);
    expect(cleared.stdout).toContain("pr-drive-999");
    const after = await runDriveIn(dir, stateDir, args, tree);
    expectSpawnExitNot({ ...after, stdout: null }, 11);
    expect(existsSync(ran)).toBe(true);
  }, 60_000);
});
