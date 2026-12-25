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
import { pollUntil, runDriveIn, spawnDriveIn } from "./drive-loop-harness.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();

const conflictFixture = {
  threads: [],
  checkRuns: [DORMANT_ARM],
  mergeable: "CONFLICTING",
  mergeStateStatus: "DIRTY",
};

const writer = join(import.meta.dir, "drive-pr-push-held-finish-fixtures.ts");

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
    const gone = await pollUntil(() => {
      try {
        process.kill(bgPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 200);
    if (!gone) {
      try {
        process.kill(bgPid, "SIGKILL");
      } catch {
        // Raced with its exit.
      }
      await Bun.sleep(100);
    }
    expect(gone).toBe(true);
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
    const gone = await pollUntil(() => {
      try {
        process.kill(bgPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 200);
    if (!gone) {
      try {
        process.kill(bgPid, "SIGKILL");
      } catch {
        // Raced with its exit.
      }
      await Bun.sleep(100);
    }
    expect(gone).toBe(true);
  },
  120_000,
);
