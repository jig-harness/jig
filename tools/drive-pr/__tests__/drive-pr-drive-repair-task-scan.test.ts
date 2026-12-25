/**
 * drive-pr suite: a repair pass's leftover processes are stopped, witnessed,
 * before any post-pass mailbox checkpoint, retry or lock release.
 */
import { expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import {
  DORMANT_ARM,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  lockDirs,
  lockHeld,
  pollUntil,
  runDriveIn,
  spawnDriveIn,
  worktreeLockNameFor,
} from "./drive-loop-harness.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();

const conflictFixture = {
  threads: [],
  checkRuns: [DORMANT_ARM],
  mergeable: "CONFLICTING",
  mergeStateStatus: "DIRTY",
};

const writer = join(import.meta.dir, "drive-pr-push-held-finish-fixtures.ts");

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether the drive ended `pid`; one it left is ended here, so no test leaks it. */
async function endedByDriver(pid: number): Promise<boolean> {
  const gone = await pollUntil(() => !isRunning(pid), 200);
  if (!gone) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Raced with its exit.
    }
    await Bun.sleep(100);
  }
  return gone === true;
}

it.skipIf(process.platform !== "linux")(
  "stops a held repair's detached task before a pause and a stop signal can release its locks",
  async () => {
    const name = "held-repair-pause-stop";
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(conflictFixture, tree);
    const started = join(dir, "pass-started");
    const release = join(dir, "pass-release");
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        'F="$DRIVE_PR_FIXTURES"',
        ': > "$F/pass-started"',
        'n=0; while [ ! -e "$F/pass-release" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done',
        `setsid sh -c 'echo $$ > "$0"; exec sleep 60' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
        'i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
        `'${process.execPath}' '${writer}' || exit 70`,
        "exit 17",
      ].join("\n"),
    ];
    const mailboxDir = join(dir, "drive-mailbox");
    const proc = spawnDriveIn(dir, stateDir, args, tree, {
      env: {
        DRIVE_PR_MAILBOX_DIR: mailboxDir,
        DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "2",
        DRIVE_PR_PAUSE_MAX_SEC: "30",
      },
    });
    expect(await pollUntil(() => existsSync(started), 1200)).toBe(true);
    await appendDirective(mailboxDir, "999", "test", "pause");
    writeFileSync(release, "");
    const log = join(stateDir, "drive-pr-999.log");
    const paused = await pollUntil(
      () =>
        existsSync(log) &&
        readFileSync(log, "utf8").includes(
          "paused by mailbox directive; waiting for resume --target pause",
        ),
      800,
    );
    expect(paused).toBe(true);
    const bgPid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    proc.kill("SIGTERM");
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expectSpawnExit({ exitCode, stdout: null, stderr }, 143);
    expect(stderr).toContain("paused by mailbox directive");
    expect(await endedByDriver(bgPid)).toBe(true);
  },
  120_000,
);

it.skipIf(process.platform !== "linux")(
  "stops what a repair pass that is not held left running before it continues",
  async () => {
    const name = "repair-general-scan";
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(conflictFixture, tree);
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        'F="$DRIVE_PR_FIXTURES"',
        `setsid sh -c 'echo $$ > "$0"; exec sleep 60' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
        'i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
        "exit 0",
      ].join("\n"),
    ];
    const r = await runDriveIn(dir, stateDir, args, tree, {
      env: { DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1" },
    });
    expectSpawnExit({ ...r, stdout: null }, 9);
    expect(r.stderr).toContain("left 1 process(es) it started still running");
    const bgPid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    expect(await endedByDriver(bgPid)).toBe(true);
  },
  120_000,
);

it.skipIf(process.platform !== "linux").each(["repair", "review"] as const)(
  "a stop signal while a %s pass's leftovers are still being looked for does not release its locks",
  async (kind) => {
    const name = `scan-stop-${kind}`;
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(
      kind === "repair"
        ? conflictFixture
        : { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      tree,
    );
    const left = join(dir, "pass-left");
    const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
    // The leftover ignores SIGTERM, so ending it takes the driver a while.
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        'F="$DRIVE_PR_FIXTURES"',
        `setsid sh -c 'trap "" TERM; echo $$ > "$0"; while :; do sleep 0.1; done' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
        'i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
        ': > "$F/pass-left"',
        "exit 0",
      ].join("\n"),
    ];
    const proc = spawnDriveIn(dir, stateDir, args, tree, {
      env: { DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1" },
    });
    expect(await pollUntil(() => existsSync(left), 1200)).toBe(true);
    const bgPid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    // The driver has seen the pass end and waits out the leftover's grace.
    await Bun.sleep(1_000);
    proc.kill("SIGTERM");
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const alive = isRunning(bgPid);
    await endedByDriver(bgPid);
    expectSpawnExit({ exitCode, stdout: null, stderr }, 143);
    expect(stderr).toContain("stopping the active pass");
    // The locks go only after the leftover does. A host whose own processes
    // the scan cannot read leaves it running, and keeps the locks.
    const kept = lockHeld(locks.pr) && lockHeld(locks.worktree);
    expect({ alive, kept }).not.toEqual({ alive: true, kept: false });
    if (!stderr.includes("could not witness")) expect(alive).toBe(false);
  },
  120_000,
);
