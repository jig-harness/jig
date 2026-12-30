/**
 * drive-pr suite: a driver lock's live holder whose recorded process identity
 * is confirmed stays live past the heartbeat window, so a live retention loop
 * keeps its locks when its heartbeat cannot be written.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { ownIdentity, thisHost } from "../../../plugin/shared/liveness.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import {
  claimLive,
  heartbeatStaleMs,
} from "../../../packages/harness/src/skills/drive-pr/lib/claim.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import { readLock } from "../../../packages/harness/src/skills/drive-pr/lib/lock-listing.ts";
import {
  DORMANT_ARM,
  tmpRoot,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  lockDirs,
  lockHeld,
  pollUntil,
  refuseWrites,
  runDriveIn,
  spawnDriveIn,
  worktreeLockNameFor,
} from "./drive-loop-harness.ts";
import { lockRow, putLock, runningPassRecorded } from "./state-rows.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();

describe("a driver lock's live holder", () => {
  let root = "";
  let stateDir = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "jig-lock-liveness-"));
    stateDir = join(root, "clone");
    mkdirSync(stateDir);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("claimLive stays live past the heartbeat window once identity is confirmed", () => {
    const beyond = heartbeatStaleMs() + 1;
    expect(
      claimLive({
        pid: process.pid,
        host: hostname(),
        platform: process.platform,
        ageMs: beyond,
        identified: true,
      }),
    ).toBe(true);
    expect(
      claimLive({
        pid: process.pid,
        host: hostname(),
        platform: process.platform,
        ageMs: beyond,
      }),
    ).toBe(false);
  });

  it("the listing reads a live holder matching its recorded identity as live past the heartbeat window", () => {
    const identity = ownIdentity();
    const host = thisHost();
    putLock(stateDir, "pr-drive-90", {
      pid: process.pid,
      host: hostname(),
      hostId: host.hostId,
      bootId: host.bootId,
      start: identity.start,
      renewedAt: isoFromMs(currentMs() - heartbeatStaleMs() - 60_000),
    });
    expect(readLock(stateDir, "pr", "90").state).toBe("live");
  });
});

const UNREADABLE_PID = 2_147_483_647;

function writeProcStat(
  dir: string,
  entry: string,
  ticks: number,
  parent = 1,
  group = 0,
): void {
  mkdirSync(dir, { recursive: true });
  const fields = [
    "S",
    String(parent),
    String(group),
    ...Array<string>(16).fill("0"),
    String(ticks),
  ];
  writeFileSync(
    join(dir, "stat"),
    `${entry} (confined-helper) ${fields.join(" ")}\n`,
  );
}

/** A fake process list with one owned process whose environment is denied. */
function unreadableProc(name: string): string {
  const root = join(tmpRoot, `${name}-proc`);
  writeProcStat(join(root, "self"), "self", 1);
  writeFileSync(join(root, "self", "cgroup"), "0::/pass\n");
  const candidate = join(root, String(UNREADABLE_PID));
  writeProcStat(candidate, String(UNREADABLE_PID), Number.MAX_SAFE_INTEGER);
  writeFileSync(join(candidate, "cmdline"), "/bin/confined-helper\0arg\0");
  const environ = join(candidate, "environ");
  if (process.getuid?.() === 0) mkdirSync(environ);
  else writeFileSync(environ, "", { mode: 0 });
  expect(() => readFileSync(environ)).toThrow(/EACCES|EPERM|EISDIR/);
  return root;
}

it.skipIf(process.platform !== "linux")(
  "keeps recovery closed while a live retention loop's heartbeat cannot be written",
  async () => {
    const name = "held-repair-live-retention";
    const procRoot = unreadableProc(name);
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(
      {
        threads: [],
        checkRuns: [DORMANT_ARM],
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      },
      tree,
    );
    const writer = join(
      import.meta.dir,
      "drive-pr-push-held-finish-fixtures.ts",
    );
    const ready = join(dir, "retention-ready");
    const started = `${ready}-started`;
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      `: pass for 999; : > '${started}'; n=0; while [ ! -e '${ready}' ] && [ $n -lt 600 ]; do sleep 0.1; n=$((n+1)); done; '${process.execPath}' '${writer}' || exit 70; exit 17`,
    ];
    const settings = {
      env: {
        DRIVE_PR_PROC_ROOT: procRoot,
        DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "2",
        // Keep the heartbeat from rewriting renewed_at while the test ages it.
        DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "600000",
      },
    };
    const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
    const running = spawnDriveIn(dir, stateDir, args, tree, settings);
    const row = await pollUntil(
      () =>
        existsSync(started) &&
        runningPassRecorded(stateDir, locks.pr.name) &&
        lockRow(stateDir, locks.pr.name) &&
        lockRow(stateDir, locks.worktree.name)
          ? lockRow(stateDir, locks.pr.name)
          : undefined,
      1200,
    );
    if (row === undefined || row === null)
      throw new Error("the drive never started its pass");
    const allowDetail = refuseWrites(stateDir, "locks", {}, ["detail"]);
    for (const slot of [locks.pr, locks.worktree]) {
      const held = lockRow(stateDir, slot.name);
      if (held === null) throw new Error("a driver lock vanished");
      // A directory where the fallback record is staged makes its write
      // fail while the record itself still reads as absent.
      mkdirSync(
        join(stateDir, `pending-pass-${held.token}.json.${held.pid}.tmp`),
      );
    }
    writeFileSync(ready, "");
    const log = join(stateDir, "drive-pr-999.log");
    const waiting = await pollUntil(
      () =>
        existsSync(log) &&
        readFileSync(log, "utf8").includes(
          "Staying alive and keeping the locks",
        ),
      800,
    );
    expect(waiting).toBe(true);
    // Age both lock heartbeats past the staleness window; the recorded
    // process identity still matches the live retention loop.
    const drive = driveDb(stateDir);
    const old = isoFromMs(currentMs() - heartbeatStaleMs() - 60_000);
    for (const slot of [locks.pr, locks.worktree]) {
      drive.db.run(
        "UPDATE locks SET renewed_at = ? WHERE clone = ? AND name = ?",
        [old, drive.clone, slot.name],
      );
    }
    const rival = await runDriveIn(dir, stateDir, args, tree, settings);
    expectSpawnExit({ ...rival, stdout: null }, 11);
    expect(rival.stderr).toContain("another driver already holds");
    expect(rival.stderr).not.toContain("recovered a stale");
    // Waiting would never free it: the refusal names the way that does.
    expect(rival.stderr).toContain("run drives.ts --stop <PR>. An aged");
    process.kill(row.pid, "SIGTERM");
    const [stoppedErr, stoppedCode] = await Promise.all([
      new Response(running.stderr).text(),
      running.exited,
    ]);
    expectSpawnExit(
      { exitCode: stoppedCode, stdout: null, stderr: stoppedErr },
      143,
    );
    allowDetail();
    expect(lockHeld(locks.worktree)).toBe(true);
  },
  120_000,
);

it
  .skipIf(process.platform !== "linux")
  .each(["processes end", "driver is stopped"] as const)(
  "keeps a review pass's driver alive while its pass can be neither recorded nor witnessed gone, until %s",
  async (ending) => {
    const name = `review-unrecorded-${ending.replaceAll(" ", "-")}`;
    const procRoot = unreadableProc(name);
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      tree,
    );
    const ready = join(tmpRoot, `${name}-ready`);
    const started = `${ready}-started`;
    const args = [
      "--no-head-sync",
      "--max-rounds",
      "2",
      "--",
      "sh",
      "-c",
      `: pass for 999; : > '${started}'; n=0; while [ ! -e '${ready}' ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done; exit 0`,
    ];
    const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
    const running = runDriveIn(dir, stateDir, args, tree, {
      env: { DRIVE_PR_PROC_ROOT: procRoot },
    });
    const row = await pollUntil(
      () =>
        existsSync(started) && runningPassRecorded(stateDir, locks.pr.name)
          ? (lockRow(stateDir, locks.pr.name) ?? undefined)
          : undefined,
      1200,
    );
    if (row === undefined) throw new Error("the drive never started its pass");
    const allowWrites = refuseWrites(
      stateDir,
      "locks",
      { name: locks.pr.name },
      ["detail"],
    );
    mkdirSync(join(stateDir, `pending-pass-${row.token}.json.${row.pid}.tmp`));
    writeFileSync(ready, "");
    const log = join(stateDir, "drive-pr-999.log");
    await pollUntil(
      () =>
        existsSync(log) &&
        readFileSync(log, "utf8").includes(
          "Staying alive and keeping the locks",
        ),
      1600,
    );
    expect(readFileSync(log, "utf8")).toContain(
      "Staying alive and keeping the locks",
    );
    if (ending === "processes end")
      rmSync(join(procRoot, String(UNREADABLE_PID)), { recursive: true });
    else process.kill(row.pid, "SIGTERM");
    const ended = await running;
    allowWrites();
    const stopped = ending === "driver is stopped";
    // The next pass cannot be recorded either, so it does not start.
    expectSpawnExit({ ...ended, stdout: null }, stopped ? 143 : 1);
    if (!stopped)
      expect(ended.stderr).toContain("not starting the pass: it could not");
    expect(ended.stderr).toContain(
      stopped ? "NOT releasing the locks" : "They are gone now.",
    );
    expect(lockHeld(locks.worktree)).toBe(stopped);
    expect(lockHeld(locks.pr)).toBe(stopped);
  },
  120_000,
);
