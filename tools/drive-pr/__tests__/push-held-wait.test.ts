/**
 * drive-pr suite: a push refused by a mailbox `hold-push` directive waits for
 * the hold's resume and re-runs the round instead of ending the drive.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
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
  DORMANT_ARM,
  SCRIPTS,
  binDir,
  gitCleanEnv,
  scratchClean,
  tmpRoot,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import {
  DRIVE_PACING_ENV,
  runDriveIn,
  spawnDriveIn,
} from "./drive-loop-harness.ts";
import { lockRow } from "./state-rows.ts";
import { copyScratchWithOrigin } from "../../../plugin/shared/__tests__/scratch-repo-templates.ts";
import { shellQuote } from "../../../plugin/shared/cli.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";

useDrivePrSuite();

const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

const HELD_FINISH_WRITER = join(
  import.meta.dir,
  "drive-pr-push-held-finish-fixtures.ts",
);
const writeHeldFinish = `'${process.execPath}' '${HELD_FINISH_WRITER}' || exit 70`;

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
      ": pass for 999",
      'if [ ! -e "$DRIVE_PR_FIXTURES/pass-runs" ]; then',
      '  echo run > "$DRIVE_PR_FIXTURES/pass-runs"',
      `  ${writeHeldFinish}`,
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
      `  ${writeHeldFinish}`,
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
        `echo "pass for 999: RAN_TH""E_PASS" >&2; ${writeHeldFinish}; exit 17`,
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

describe("a pass exit 17 without a push-refusal finish record", () => {
  it("is a failed review pass, not a hold already cleared", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--",
        "sh",
        "-c",
        'echo "pass for 999: BARE_17" >&2; exit 17',
      ],
      undefined,
      { env: { DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox") } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain("pass failed on round 1 (exit 17)");
    expect(r.stderr).not.toContain(
      "hold already cleared — re-running the round",
    );
    expect(r.stderr).not.toContain("waiting for resume --target hold-push");
  }, 30_000);

  it("is a failed conflict-resolution pass, not a retried hold", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      checkRuns: [DORMANT_ARM],
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", "sh", "-c", ": pass for 999; exit 17"],
      undefined,
      {
        env: {
          DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
          DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
        },
      },
    );
    expectSpawnExit({ ...r, stdout: null }, 9);
    expect(r.stderr).toContain(
      "the conflict-resolution pass failed; stopping with the manual fix below.",
    );
    expect(r.stderr).not.toContain(
      "hold already cleared — re-running the round",
    );
  }, 30_000);
});

describe("a held round on the last allowed attempt", () => {
  it("re-runs the round once and still bounds the head's attempts", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
    });
    const passScript = [
      ": pass for 999",
      'if [ ! -e "$DRIVE_PR_FIXTURES/pass-runs" ]; then',
      '  echo run > "$DRIVE_PR_FIXTURES/pass-runs"',
      `  ${writeHeldFinish}`,
      "  exit 17",
      "fi",
      'echo run >> "$DRIVE_PR_FIXTURES/pass-runs"',
      "exit 0",
    ].join("\n");
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--max-rounds", "1", "--", "sh", "-c", passScript],
      undefined,
      {
        env: {
          DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
          DRIVE_PR_STALL_ROUNDS: "0",
        },
      },
    );
    expect(r.stderr).toContain("hold already cleared — re-running the round");
    expect(r.stderr).toContain("hit --max-rounds (1)");
    expect(
      readFileSync(join(dir, "pass-runs"), "utf8").trim().split("\n"),
    ).toEqual(["run", "run"]);
  }, 30_000);
});

describe("a conflict-resolution pass whose push a hold-push refused", () => {
  it("waits for the hold to clear and re-runs without spending the repair budget", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      checkRuns: [DORMANT_ARM],
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
    });
    const passScript = [
      ": pass for 999",
      'if [ ! -e "$DRIVE_PR_FIXTURES/conflict-runs" ]; then',
      '  echo run > "$DRIVE_PR_FIXTURES/conflict-runs"',
      `  ${writeHeldFinish}`,
      "  exit 17",
      "fi",
      'echo run >> "$DRIVE_PR_FIXTURES/conflict-runs"',
      "exit 0",
    ].join("\n");
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", "sh", "-c", passScript],
      undefined,
      {
        env: {
          DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
          DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
        },
      },
    );
    expectSpawnExit({ ...r, stdout: null }, 9);
    expect(r.stderr).toContain("hold already cleared — re-running the round");
    expect(r.stderr).not.toContain(
      "the conflict-resolution pass failed; stopping with the manual fix below.",
    );
    expect(
      r.stderr.match(/Running conflict-resolution pass 1\/1/g)?.length,
    ).toBe(2);
    expect(
      readFileSync(join(dir, "conflict-runs"), "utf8").trim().split("\n"),
    ).toEqual(["run", "run"]);
  }, 30_000);

  it("ends the wait with PUSH_HOLD_TIMEOUT while the hold stays active", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      checkRuns: [DORMANT_ARM],
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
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
        `: pass for 999; ${writeHeldFinish}; exit 17`,
      ],
      undefined,
      {
        env: {
          DRIVE_PR_MAILBOX_DIR: mailboxDir,
          DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
          DRIVE_PR_PAUSE_MAX_SEC: "1",
        },
      },
    );
    expectSpawnExit({ ...r, stdout: null }, PUSH_HOLD_TIMEOUT_EXIT);
    expect(r.stderr).toContain("push remained held");
    expect(lockRow(stateDir, "pr-drive-999")).toBeNull();
  }, 30_000);
});

describe("a held review pass that goes on to a later outcome", () => {
  it("reports PR_NOT_OPEN from a later exit 5 rather than retrying the hold", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--",
        "sh",
        "-c",
        `echo "pass for 999: RAN_TH""E_PASS" >&2; ${writeHeldFinish}; exit 5`,
      ],
      undefined,
      { env: { DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox") } },
    );
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("pass reported the PR is no longer open");
    expect(r.stderr).not.toContain("re-running the round");
  }, 30_000);
});

describe("a held conflict-resolution pass that left a task running", () => {
  it("stops the task, witnessed, before the round runs again", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      checkRuns: [DORMANT_ARM],
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
    });
    const passScript = [
      ": pass for 999",
      'F="$DRIVE_PR_FIXTURES"',
      'if [ ! -e "$F/conflict-runs" ]; then',
      '  echo run > "$F/conflict-runs"',
      `  setsid sh -c 'echo $$ > "$0"; exec sleep 60' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
      '  i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
      `  ${writeHeldFinish}`,
      "  exit 17",
      "fi",
      'echo run >> "$F/conflict-runs"',
      'if kill -0 "$(cat "$F/bg-pid")" 2>/dev/null; then echo alive > "$F/bg-state"; else echo gone > "$F/bg-state"; fi',
      "exit 0",
    ].join("\n");
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", "sh", "-c", passScript],
      undefined,
      {
        env: {
          DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
          DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
        },
      },
    );
    const pid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already stopped by the driver.
    }
    expect(r.stderr).toContain("still running; stopping them");
    expect(r.stderr).toContain("hold already cleared — re-running the round");
    expect(readFileSync(join(dir, "bg-state"), "utf8").trim()).toBe("gone");
  }, 30_000);
});

describe("a held push refused through finish-round.ts", () => {
  it("turns guarded-push's refusal into PUSH_HELD and exercises a driver retry", async () => {
    const repo = copyScratchWithOrigin(
      join(tmpRoot, `held-finish-${process.pid}-${Date.now()}`),
      gitCleanEnv(),
    );
    const { dir, stateDir } = rawFixture(
      {
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: repo.head,
        reviewedSha: repo.head,
      },
      repo.dir,
    );
    const mailboxDir = join(dir, "mailbox");
    await appendDirective(mailboxDir, "999", "test", "hold-push");
    const pushLog = join(dir, "pushed.log");
    const gitBin = join(dir, "gitbin");
    mkdirSync(gitBin, { recursive: true });
    const realGit = unshimmedGit();
    if (realGit === null) throw new Error("no real git on PATH");
    writeFakeProgram(
      join(gitBin, "git"),
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "push" ]; then',
        `  printf '%s\\n' "$*" >> ${shellQuote(pushLog)}`,
        "  exit 0",
        "fi",
        `exec ${shellQuote(realGit)} "$@"`,
        "",
      ].join("\n"),
    );
    const finishRound = join(SCRIPTS, "finish-round.ts");
    const passScript = [
      ": pass for 999",
      'if [ ! -e "$DRIVE_PR_FIXTURES/pass-runs" ]; then',
      '  echo run > "$DRIVE_PR_FIXTURES/pass-runs"',
      `  ${shellQuote(process.execPath)} ${shellQuote(finishRound)} 999 --json`,
      "  code=$?",
      '  echo "pass for 999: FINISH_ROUND_EXIT_$code" >&2',
      '  exit "$code"',
      "fi",
      'echo run >> "$DRIVE_PR_FIXTURES/pass-runs"',
      `printf '%s' '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}' > "$DRIVE_PR_FIXTURES/threads.json"`,
      'echo "pass for 999: RAN_TH""E_PASS" >&2',
      "exit 0",
    ].join("\n");
    const proc = spawnDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", "sh", "-c", passScript],
      repo.dir,
      {
        extraBinDir: gitBin,
        env: {
          DRIVE_PR_MAILBOX_DIR: mailboxDir,
          DRIVE_PR_PAUSE_MAX_SEC: "20",
        },
      },
    );
    const logPath = join(stateDir, "drive-pr-999.log");
    for (let n = 0; n < 400; n++) {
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
    expect(stderr).toContain("FINISH_ROUND_EXIT_17");
    expect(stderr).toContain("resumed — re-running the round");
    expect(
      readFileSync(join(dir, "pass-runs"), "utf8").trim().split("\n"),
    ).toEqual(["run", "run"]);
    expect(existsSync(pushLog)).toBe(false);
    expect(lockRow(stateDir, "pr-drive-999")).toBeNull();
  }, 45_000);
});
