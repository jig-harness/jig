/**
 * drive-pr suite: a push refused by a mailbox `hold-push` directive waits for
 * the hold's resume and re-runs the round instead of ending the drive.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import {
  MAILBOX_PAUSE_TIMEOUT_EXIT,
  MAILBOX_STOPPED_EXIT,
  PUSH_HOLD_TIMEOUT_EXIT,
} from "../../../packages/harness/src/skills/drive-pr/drive.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  SCRIPTS,
  binDir,
  gitCleanEnv,
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { DRIVE_PACING_ENV, runDriveIn } from "./drive-loop-harness.ts";
import { lockRow } from "./state-rows.ts";

useDrivePrSuite();

const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

describe("a push held by a mailbox hold-push directive", () => {
  it("waits, resumes, and re-runs the round to finish", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
    });
    const mailboxDir = join(dir, "mailbox");
    await appendDirective(mailboxDir, "999", "test", "hold-push");
    const passScript = [
      'if [ ! -e "$DRIVE_PR_FIXTURES/pass-runs" ]; then',
      '  echo run > "$DRIVE_PR_FIXTURES/pass-runs"',
      '  echo "pass for 999: RAN_TH""E_PASS" >&2',
      "  exit 17",
      "fi",
      'echo run >> "$DRIVE_PR_FIXTURES/pass-runs"',
      `printf '%s' '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}' > "$DRIVE_PR_FIXTURES/threads.json"`,
      'echo "pass for 999: RAN_TH""E_PASS" >&2',
      "exit 0",
    ].join("\n");
    const proc = Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "drive.ts"),
        "999",
        "--no-head-sync",
        "--",
        "sh",
        "-c",
        passScript,
      ),
      {
        cwd: scratchClean.dir,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_HANDOFF_DIR: join(dir, "handoff"),
          ...DRIVE_PACING_ENV,
          DRIVE_PR_MAILBOX_DIR: mailboxDir,
          DRIVE_PR_PAUSE_MAX_SEC: "20",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const logPath = join(stateDir, "drive-pr-999.log");
    for (let n = 0; n < 200; n++) {
      if (
        existsSync(logPath) &&
        readFileSync(logPath, "utf8").includes(
          "waiting for resume --target hold-push",
        )
      )
        break;
      await Bun.sleep(50);
    }
    expect(readFileSync(logPath, "utf8")).toContain(
      "waiting for resume --target hold-push",
    );
    await appendDirective(mailboxDir, "999", "test", "resume", {
      target: "hold-push",
    });
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expectSpawnExit({ exitCode, stdout: null, stderr }, 0);
    expect(stderr).toContain("resumed — re-running the round");
    expect(
      readFileSync(join(dir, "pass-runs"), "utf8").trim().split("\n"),
    ).toEqual(["run", "run"]);
    expect(lockRow(stateDir, "pr-drive-999")).toBeNull();
  }, 30_000);

  it("stops what a held pass left running before the round runs again", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    });
    const passScript = [
      'F="$DRIVE_PR_FIXTURES"',
      'if [ ! -e "$F/pass-runs" ]; then',
      '  echo run > "$F/pass-runs"',
      `  setsid sh -c 'echo $$ > "$0"; exec sleep 60' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
      '  i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
      '  echo "pass for 999: RAN_TH""E_PASS" >&2',
      "  exit 17",
      "fi",
      'if kill -0 "$(cat "$F/bg-pid")" 2>/dev/null; then echo alive > "$F/bg-state"; else echo gone > "$F/bg-state"; fi',
      "exit 1",
    ].join("\n");
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", "sh", "-c", passScript],
      undefined,
      { env: { DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox") } },
    );
    const pid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already stopped by the driver.
    }
    expect(r.stderr).toContain("hold already cleared — re-running the round");
    expect(readFileSync(join(dir, "bg-state"), "utf8").trim()).toBe("gone");
  }, 30_000);

  it("ends a held push's wait with PUSH_HOLD_TIMEOUT, not the pause or stop codes", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    });
    const mailboxDir = join(dir, "mailbox");
    await appendDirective(mailboxDir, "999", "test", "hold-push");
    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--",
        "sh",
        "-c",
        'echo "pass for 999: RAN_TH""E_PASS" >&2; exit 17',
      ],
      undefined,
      {
        env: {
          DRIVE_PR_MAILBOX_DIR: mailboxDir,
          DRIVE_PR_PAUSE_MAX_SEC: "1",
        },
      },
    );
    const result = { exitCode: r.exitCode, stdout: null, stderr: r.stderr };
    expectSpawnExit(result, PUSH_HOLD_TIMEOUT_EXIT);
    expectSpawnExitNot(result, MAILBOX_PAUSE_TIMEOUT_EXIT);
    expectSpawnExitNot(result, MAILBOX_STOPPED_EXIT);
    expect(r.stderr).toContain("push remained held");
    expect(lockRow(stateDir, "pr-drive-999")).toBeNull();
  });
});
