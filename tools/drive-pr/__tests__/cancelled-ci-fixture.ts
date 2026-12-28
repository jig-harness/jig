/**
 * Shared fixtures for the drive-pr cancelled-CI test files: converged heads
 * whose final CI carries cancelled checks, a timed-out job, and the forge
 * read failures that stop the drive.
 */
import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { REPLACEMENT_WINDOW_MS } from "../../../packages/harness/src/skills/drive-pr/lib/cancelled-recovery.ts";
import {
  binDir,
  type CheckRunFixture,
  DORMANT_ARM,
  gitCleanEnv,
  REVIEWER_RUN,
  SCRIPTS,
  scratchClean,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

export const exits = (r: { stderr: string; exitCode: number }, code: number) =>
  expectSpawnExit({ ...r, stdout: null }, code);

/** A fixture, with the head's workflow runs in the API's own shape. */
export const writeFixture = (
  f: Parameters<typeof rawFixture>[0] & {
    workflowRuns: Array<Record<string, unknown>>;
  },
) => {
  const written = rawFixture(f, scratchClean.dir);
  writeFileSync(
    join(written.dir, "workflow-runs.json"),
    JSON.stringify({ workflow_runs: f.workflowRuns }),
  );
  return written;
};

// Echoes the whole repair channel, so a test can assert that the pass ran, what
// it was told, and, on a run that must spend no pass, that it did not.
export const PASS_RUNS = [
  "sh",
  "-c",
  'echo "pass for 999: RAN_TH""E_PASS TASK=$DRIVE_PR_ROUND_TASK RUNS=[$DRIVE_PR_ROUND_FAILED_RUNS]" >&2; exit 0',
];

export const OPENED = "2026-09-10T10:00:00Z";
export const LATER = "2026-09-10T10:01:00Z";

export const workflowRun = (
  id: number,
  conclusion: string,
  event = "pull_request",
  at = OPENED,
) => ({
  id,
  workflow_id: 7,
  event,
  status: "completed",
  conclusion,
  check_suite_id: id,
  created_at: at,
  run_started_at: at,
});

export const check = (
  name: string,
  conclusion: string,
  suite: number,
  at = OPENED,
): CheckRunFixture => ({
  name,
  status: "completed",
  conclusion,
  app: "github-actions",
  started: at,
  completed_at: at,
  check_suite: { id: suite },
});

// The drivers below read a trusted base snapshot (./scratch-policy.ts), which
// grants the once-per-head failed-job retry by default. These cases are about
// what a repair pass is told, so each overlay turns that retry off.

/** The consumer configuration of a repository with required checks and no hold. */
export function noHoldOverlay(dir: string): string {
  const overlay = join(dir, "no-hold.yaml");
  writeFileSync(
    overlay,
    [
      "repository:",
      "  base_branch: develop",
      "review:",
      '  bots: ["review-bot[bot]"]',
      "  reviewer_app: example-review",
      "dispatch:",
      "  person: drive-user",
      "ci:",
      "  required_checks: [code-quality-and-build, tests, Schema gate]",
      "  rerun_failed_once: false",
      "",
    ].join("\n"),
  );
  return overlay;
}

/** The suite's fixture configuration, whose last section is `ci:`, without the retry. */
export function noRetryFixtureOverlay(dir: string): string {
  const fixture = readFileSync(
    join(import.meta.dir, "fixtures", "overlay.yaml"),
    "utf8",
  );
  expect(
    fixture
      .trimEnd()
      .split("\n")
      .findLast((line) => !line.startsWith(" ")),
  ).toBe("ci:");
  const overlay = join(dir, "no-retry.yaml");
  writeFileSync(overlay, `${fixture.trimEnd()}\n  rerun_failed_once: false\n`);
  return overlay;
}

/** Drive a converged head with these checks and runs, in a repository without a hold. */
export async function driveConverged(
  checkRuns: CheckRunFixture[],
  workflowRuns: Array<Record<string, unknown>>,
  env: Record<string, string> = {},
  spentRecovery = false,
  forgeFails: Record<string, number> = {},
) {
  const { dir, stateDir } = writeFixture({
    threads: [],
    head: scratchClean.head,
    reviewedSha: scratchClean.head,
    checkRuns: [REVIEWER_RUN, DORMANT_ARM, ...checkRuns],
    workflowRuns,
  });
  if (spentRecovery) await seedRecovery(dir, stateDir, true);
  writeForgeFails(dir, forgeFails);
  return runDriveIn(
    dir,
    stateDir,
    ["--keep-draft", "--no-head-sync", "--", ...PASS_RUNS],
    undefined,
    { env: { JIG_OVERLAY: noHoldOverlay(dir), ...env } },
  );
}

/** Counts for the harness's failing forge reads, by the file that holds each. */
export function writeForgeFails(
  dir: string,
  counts: Record<string, number>,
): void {
  for (const [file, count] of Object.entries(counts))
    writeFileSync(join(dir, file), String(count));
}

export const READ_ENV = { DRIVE_PR_RECOVERY_READ_RETRY_MS: "10" };

/** A minute past the cancelled-run recovery's replacement window. */
export const PAST_WINDOW = REPLACEMENT_WINDOW_MS + 60_000;

/** Seed elapsed recovery time in a subprocess, without waiting on the wall clock. */
export async function seedRecovery(
  dir: string,
  stateDir: string,
  spent: boolean,
) {
  const script = join(dir, "seed-recovery.ts");
  writeFileSync(
    script,
    `
    const { driveDb } = await import(${JSON.stringify(pathToFileURL(join(SCRIPTS, "lib/state/db.ts")).href)});
    const { resolveStateDir } = await import(${JSON.stringify(pathToFileURL(join(SCRIPTS, "lib/state/store.ts")).href)});
    const drive = driveDb(await resolveStateDir());
    drive.db.run("INSERT OR REPLACE INTO cancelled_ci (clone, pr, head, first_seen, requested_at) VALUES (?, ?, ?, ?, ?)",
      [drive.clone, "999", ${JSON.stringify(scratchClean.head)}, Date.now() - ${PAST_WINDOW}, ${spent ? `Date.now() - ${PAST_WINDOW}` : "null"}]);
  `,
  );
  await expectSpawnExited(
    Bun.spawn([process.execPath, script], {
      cwd: scratchClean.dir,
      env: { ...gitCleanEnv(), DRIVE_PR_STATE_DIR: stateDir },
      stdout: "pipe",
      stderr: "pipe",
    }),
    0,
  );
}

/** Both the wait and the spent pass would show here: a cancelled check spends no pass. */
export function expectNoRepairPass(stderr: string): void {
  expect(stderr).not.toContain("RAN_THE_PASS");
  expect(stderr).not.toContain("Running CI-repair pass");
  expect(stderr).not.toContain("stopping for /fix-ci");
}

/** Echoes what a repair pass is told, its detail included. */
export const TOLD_PASS = [
  "sh",
  "-c",
  'echo "pass for 999: RAN_TH""E_PASS TASK=$DRIVE_PR_ROUND_TASK RUNS=[$DRIVE_PR_ROUND_FAILED_RUNS] DETAIL=[$DRIVE_PR_ROUND_TASK_DETAIL]" >&2; exit 0',
];

export const RUNNER_TIMEOUT =
  "The job running on runner r1 has exceeded the maximum execution time of 30 minutes.";

/**
 * Drive a converged head whose cancelled checks the runner stopped at their
 * 30-minute limit, with the head's once-per-head re-run already spent: a
 * cancellation would park there.
 */
export async function driveTimedOut(
  checkRuns: CheckRunFixture[],
  workflowRuns: Array<Record<string, unknown>>,
) {
  const { dir, stateDir } = writeFixture({
    threads: [],
    head: scratchClean.head,
    reviewedSha: scratchClean.head,
    checkRuns: [REVIEWER_RUN, DORMANT_ARM, ...checkRuns],
    workflowRuns,
  });
  await seedRecovery(dir, stateDir, true);
  const listed = join(dir, "check-runs.json");
  const runs = JSON.parse(readFileSync(listed, "utf8")) as {
    check_runs: Array<Record<string, unknown>>;
  };
  for (const run of runs.check_runs)
    if (run.conclusion === "cancelled")
      run.output = { ...(run.output as object), annotations_count: 1 };
  writeFileSync(listed, JSON.stringify(runs));
  const bin = join(dir, "annotations-bin");
  mkdirSync(bin);
  writeFakeProgram(
    join(bin, "gh"),
    `#!/bin/sh
case "$*" in
  *check-runs/*/annotations*)
    echo '[{"annotation_level":"failure","message":"${RUNNER_TIMEOUT}"}]'; exit 0 ;;
esac
exec "${join(binDir, "gh")}" "$@"
`,
  );
  return runDriveIn(
    dir,
    stateDir,
    ["--keep-draft", "--no-head-sync", "--", ...TOLD_PASS],
    undefined,
    {
      env: { JIG_OVERLAY: noHoldOverlay(dir), DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
      extraBinDir: bin,
    },
  );
}

export const TIMED_OUT =
  "job `tests` ran 30m 4s and stopped at its 30-minute limit";
