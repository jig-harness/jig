/**
 * drive-pr suite: drive.ts on a converged head whose final CI carries cancelled
 * checks. A cancelled check spends no CI-repair pass; after its durable
 * recovery budget is spent, the drive parks, never reports convergence; a true failure beside it is repaired, naming the run that failed. A failure
 * only cancelled runs carry, an aggregator's, is recovered as a cancellation.
 * Shared fixtures live in drive-pr-harness.ts and drive-loop-harness.ts.
 */

import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { REPLACEMENT_WINDOW_MS } from "../../../packages/harness/src/skills/drive-pr/lib/cancelled-recovery.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import {
  binDir,
  type CheckRunFixture,
  DORMANT_ARM,
  gitCleanEnv,
  REVIEWER_RUN,
  SCRIPTS,
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { skipLongDriveFixture, state } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

const exits = (r: { stderr: string; exitCode: number }, code: number) =>
  expectSpawnExit({ ...r, stdout: null }, code);

/** A fixture, with the head's workflow runs in the API's own shape. */
const writeFixture = (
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

useDrivePrSuite();

// Every driver case here spawns one or more real drivers, each running
// several gate, repair and pass round-trips with real git subprocesses. The
// suite's 30s per-test default (scripts/test.ts) is a machine-speed
// assumption these cases cannot make: they need 10-17s on an idle laptop, and
// a shared CI runner running four of this suite's files at once takes them
// past it. This is the same end-to-end budget the drive-lock cases declare
// per test.
setDefaultTimeout(120_000);

// Echoes the whole repair channel, so a test can assert that the pass ran, what
// it was told, and, on a run that must spend no pass, that it did not.
const PASS_RUNS = [
  "sh",
  "-c",
  'echo "pass for 999: RAN_TH""E_PASS TASK=$DRIVE_PR_ROUND_TASK RUNS=[$DRIVE_PR_ROUND_FAILED_RUNS]" >&2; exit 0',
];

const OPENED = "2026-09-10T10:00:00Z";
const LATER = "2026-09-10T10:01:00Z";

const workflowRun = (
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

const check = (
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
function noHoldOverlay(dir: string): string {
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
function noRetryFixtureOverlay(dir: string): string {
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
async function driveConverged(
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
function writeForgeFails(dir: string, counts: Record<string, number>): void {
  for (const [file, count] of Object.entries(counts))
    writeFileSync(join(dir, file), String(count));
}

const READ_ENV = { DRIVE_PR_RECOVERY_READ_RETRY_MS: "10" };

/** A minute past the cancelled-run recovery's replacement window. */
const PAST_WINDOW = REPLACEMENT_WINDOW_MS + 60_000;

/** Seed elapsed recovery time in a subprocess, without waiting on the wall clock. */
async function seedRecovery(dir: string, stateDir: string, spent: boolean) {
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
function expectNoRepairPass(stderr: string): void {
  expect(stderr).not.toContain("RAN_THE_PASS");
  expect(stderr).not.toContain("Running CI-repair pass");
  expect(stderr).not.toContain("stopping for /fix-ci");
}

describe.skipIf(skipLongDriveFixture)(
  "drive.ts when a cancelled-run recovery read fails",
  () => {
    const cancelledTests = [check("tests", "cancelled", 40)];
    const cancelledRun = [workflowRun(40, "cancelled")];

    it("goes on when the workflow-runs read fails once", async () => {
      const r = await driveConverged(
        cancelledTests,
        cancelledRun,
        READ_ENV,
        true,
        { "runs-read-fails": 1 },
      );
      exits(r, 8);
      expect(r.stderr).toContain(
        "the workflow runs read failed (attempt 1 of 2, server-fault)",
      );
      expect(r.stderr).toContain("once-per-head re-run was already requested");
      expect(r.stderr).not.toContain("stopping for a re-arm");
    });

    it("stops to be re-armed, naming the read and its class, when the read keeps failing", async () => {
      const r = await driveConverged(
        cancelledTests,
        cancelledRun,
        READ_ENV,
        true,
        { "runs-read-fails": 99 },
      );
      exits(r, 4);
      expect(r.stderr).toContain(
        "cancelled CI recovery: the workflow runs read failed (server-fault): gh api actions/runs exited 1",
      );
      expect(r.stderr).toContain("HTTP 502");
      expect(r.stderr).toContain("stopping for a re-arm");
      expectNoRepairPass(r.stderr);
    });

    it("stops to be re-armed from the wait for a cancelled check's replacement", async () => {
      const r = await driveConverged(
        cancelledTests,
        cancelledRun,
        READ_ENV,
        true,
        { "hold-read-fails": 99 },
      );
      exits(r, 4);
      expect(r.stderr).toContain(
        "the pull request and CI hold read failed (server-fault)",
      );
      expectNoRepairPass(r.stderr);
    });

    it("stops to be re-armed from a failure only cancelled runs carry", async () => {
      // The first hold read is final-ready's; the recovery's comes after it.
      const r = await driveConverged(
        [
          { ...check("gates", "failure", 40), started: LATER },
          check("tests", "cancelled", 40),
        ],
        cancelledRun,
        { ...READ_ENV, DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
        true,
        { "hold-read-passes": 1, "hold-read-fails": 99 },
      );
      exits(r, 4);
      expect(r.stderr).toContain(
        "the pull request and CI hold read failed (server-fault)",
      );
      expect(r.stderr).not.toContain("could not establish the head's state");
      expectNoRepairPass(r.stderr);
    });

    it("stops to be re-armed before an authoring pass", async () => {
      const { dir, stateDir } = writeFixture({
        threads: [
          { id: "PRRT_cancelled_initial", path: "probe.ts", bot: true },
        ],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM, ...cancelledTests],
        workflowRuns: cancelledRun,
      });
      await seedRecovery(dir, stateDir, true);
      writeForgeFails(dir, { "hold-read-fails": 99 });
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", ...PASS_RUNS],
        undefined,
        { env: { JIG_OVERLAY: noHoldOverlay(dir), ...READ_ENV } },
      );
      exits(r, 4);
      expect(r.stderr).toContain(
        "the pull request and CI hold read failed (server-fault)",
      );
      expectNoRepairPass(r.stderr);
    });

    it("stops to be re-armed when the read before a re-run keeps failing", async () => {
      const { dir, stateDir } = writeFixture({
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM, ...cancelledTests],
        workflowRuns: cancelledRun,
      });
      await seedRecovery(dir, stateDir, false);
      writeForgeFails(dir, { "hold-read-passes": 1, "hold-read-fails": 99 });
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", ...PASS_RUNS],
        undefined,
        { env: { JIG_OVERLAY: noHoldOverlay(dir), ...READ_ENV } },
      );
      exits(r, 4);
      expect(r.stderr).toContain(
        "the pull request and CI hold read failed (server-fault)",
      );
    });
  },
);

describe("ci-hold.ts when a cancelled-run recovery read fails", () => {
  it("retries the hold later, naming the read and its class", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM, check("tests", "cancelled", 40)],
      workflowRuns: [workflowRun(40, "cancelled")],
    });
    writeForgeFails(dir, { "runs-read-fails": 99 });
    const overlay = join(dir, "hold.yaml");
    writeFileSync(
      overlay,
      "repository:\n  base_branch: develop\nci:\n  hold_label: ci:hold\n  required_checks: [tests, lint]\n",
    );
    const child = Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "ci-hold.ts"),
        "ensure",
        "999",
        "--expect-head",
        scratchClean.head,
      ),
      {
        cwd: scratchClean.dir,
        env: {
          ...gitCleanEnv(),
          ...READ_ENV,
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
          JIG_OVERLAY: overlay,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(child.stderr).text(),
      child.exited,
    ]);
    exits({ stderr, exitCode }, 4);
    expect(stderr).toContain("the workflow runs read failed (server-fault)");
  });
});

describe.skipIf(skipLongDriveFixture)("drive.ts on cancelled checks", () => {
  it("parks when a required cancellation persists after its recovery was spent", async () => {
    // A previous driver requested recovery on this head. Re-arming must
    // preserve that budget and park instead of waiting for another dispatcher tick.
    const r = await driveConverged(
      [check("tests", "cancelled", 40)],
      [workflowRun(40, "cancelled")],
      {},
      true,
    );
    exits(r, 8);
    expect(r.stderr).toContain("once-per-head re-run was already requested");
    expect(r.stderr).toContain("gh run rerun 40");
    expectNoRepairPass(r.stderr);
    // Never reached a certified, green end.
    expect(r.stderr).not.toContain("merge-ready");
  });

  for (const pending of [true, false]) {
    it(`recovers initial cancellation before an authoring pass even with unrelated ${pending ? "pending" : "failing"} CI`, async () => {
      const { dir, stateDir } = writeFixture({
        threads: [
          { id: "PRRT_cancelled_initial", path: "probe.ts", bot: true },
        ],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [
          REVIEWER_RUN,
          DORMANT_ARM,
          check("tests", "cancelled", 40),
          {
            ...check("unrelated", pending ? "success" : "failure", 41),
            status: pending ? "in_progress" : "completed",
            conclusion: pending ? null : "failure",
          },
        ],
        workflowRuns: [
          workflowRun(40, "cancelled"),
          {
            ...workflowRun(41, "success"),
            workflow_id: 8,
            status: pending ? "in_progress" : "completed",
            conclusion: pending ? null : "failure",
          },
        ],
      });
      await seedRecovery(dir, stateDir, true);
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", ...PASS_RUNS],
        undefined,
        { env: { JIG_OVERLAY: noHoldOverlay(dir) } },
      );
      exits(r, 8);
      expect(r.stderr).toContain("once-per-head re-run was already requested");
      expectNoRepairPass(r.stderr);
    });
  }

  it("converges once a sibling run has replaced the cancelled one", async () => {
    // The measured shape: same head, same second, a matrix never expanded, and
    // the cancelled run holding the newest id for the required check's name.
    const r = await driveConverged(
      [
        check("tests", "cancelled", 40),
        check(`suite (linux, \${{ matrix.shard }}/3)`, "cancelled", 40),
        check("tests", "success", 41),
        check("suite (linux, 1/3)", "success", 41),
      ],
      [workflowRun(40, "cancelled"), workflowRun(41, "success")],
    );
    exits(r, 0);
    expectNoRepairPass(r.stderr);
    expect(r.stderr).not.toContain("waiting for a run to replace");
  });

  it("reads a workflow_dispatch run as replacing a pull_request run", async () => {
    const r = await driveConverged(
      [check("tests", "cancelled", 40), check("tests", "success", 41)],
      [
        workflowRun(40, "cancelled"),
        workflowRun(41, "success", "workflow_dispatch", LATER),
      ],
    );
    exits(r, 0);
    expectNoRepairPass(r.stderr);
  });

  it("recovers an aggregator that failed only in a cancelled run, never repairing it", async () => {
    // The aggregator's run concluded cancelled: its failure is the cancelled
    // case, so it takes the once-per-head recovery and, with that spent, parks.
    const r = await driveConverged(
      [
        { ...check("gates", "failure", 40), started: LATER },
        check("tests", "cancelled", 40),
      ],
      [workflowRun(40, "cancelled")],
      { DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
      true,
    );
    exits(r, 8);
    expect(r.stderr).toContain("once-per-head re-run was already requested");
    expect(r.stderr).toContain("gh run rerun 40");
    expectNoRepairPass(r.stderr);
  });

  it("repairs a failure in a cancelled run that holds nothing cancelled to re-run", async () => {
    const r = await driveConverged(
      [{ ...check("gates", "failure", 40), started: LATER }],
      [workflowRun(40, "cancelled")],
      { DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
    );
    exits(r, CI_REPAIR_SPENT_EXIT);
    expect(r.stderr).toContain("TASK=ci-repair RUNS=[40]");
  });

  it("repairs a failure in a cancelled run beside one in a run that failed", async () => {
    const r = await driveConverged(
      [
        { ...check("gates", "failure", 40), started: LATER },
        check("tests", "cancelled", 40),
        { ...check("lint", "failure", 42), app: "github-actions" },
      ],
      // Another workflow: a run of the same one would replace the cancelled run.
      [
        workflowRun(40, "cancelled"),
        { ...workflowRun(42, "failure"), workflow_id: 8 },
      ],
      { DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
      true,
    );
    expect(r.stderr).not.toContain("once-per-head re-run");
    expect(r.stderr).toContain("TASK=ci-repair RUNS=[40 42]");
  });

  it("repairs an aggregator in a run that was not cancelled", async () => {
    const r = await driveConverged(
      [
        { ...check("gates", "failure", 41), started: LATER },
        check("tests", "cancelled", 41),
      ],
      [workflowRun(41, "failure")],
      { DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
    );
    expect(r.stderr).toContain("TASK=ci-repair RUNS=[41]");
    exits(r, CI_REPAIR_SPENT_EXIT);
  });

  it("tells the repair pass the failed run, not the cancelled sibling", async () => {
    // A cancelled run with a failed successor is a real failure, and the id the
    // pass is told is the failed one's, so it does not re-run the wrong run.
    const r = await driveConverged(
      [check("tests", "cancelled", 40), check("tests", "failure", 41)],
      [
        workflowRun(40, "cancelled"),
        { ...workflowRun(41, "failure"), workflow_id: 8 },
      ],
      { DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
    );
    expect(r.stderr).toContain("Running CI-repair pass 1/1");
    expect(r.stderr).toContain("TASK=ci-repair RUNS=[41]");
    expect(r.stderr).toContain("Failed run(s) behind it: 41.");
    exits(r, CI_REPAIR_SPENT_EXIT);
  });

  it("names both failed runs when they are not one", async () => {
    const r = await driveConverged(
      [
        check("tests", "failure", 41),
        { ...check("lint", "failure", 42), app: "github-actions" },
      ],
      [workflowRun(41, "failure"), workflowRun(42, "failure")],
      { DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
    );
    expect(r.stderr).toContain("TASK=ci-repair RUNS=[41 42]");
  });
});

/** Echoes what a repair pass is told, its detail included. */
const TOLD_PASS = [
  "sh",
  "-c",
  'echo "pass for 999: RAN_TH""E_PASS TASK=$DRIVE_PR_ROUND_TASK RUNS=[$DRIVE_PR_ROUND_FAILED_RUNS] DETAIL=[$DRIVE_PR_ROUND_TASK_DETAIL]" >&2; exit 0',
];

const RUNNER_TIMEOUT =
  "The job running on runner r1 has exceeded the maximum execution time of 30 minutes.";

/**
 * Drive a converged head whose cancelled checks the runner stopped at their
 * 30-minute limit, with the head's once-per-head re-run already spent: a
 * cancellation would park there.
 */
async function driveTimedOut(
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

const TIMED_OUT = "job `tests` ran 30m 4s and stopped at its 30-minute limit";

describe.skipIf(skipLongDriveFixture)(
  "drive.ts on a job stopped at its time limit",
  () => {
    const timedOutTests = {
      ...check("tests", "cancelled", 40),
      completed_at: "2026-09-10T10:30:04Z",
    };

    it("repairs it as a failure, naming the job, its limit and its run time", async () => {
      const r = await driveTimedOut(
        [timedOutTests],
        [workflowRun(40, "cancelled")],
      );
      exits(r, CI_REPAIR_SPENT_EXIT);
      expect(r.stderr).toContain(TIMED_OUT);
      expect(r.stderr).toContain(
        `TASK=ci-repair RUNS=[40] DETAIL=[tests; timed out: ${TIMED_OUT} (timeout-minutes)]`,
      );
      expect(r.stderr).not.toContain("once-per-head re-run");
      expect(r.stderr).not.toContain("requested run 40");
    });

    it("repairs an aggregator a timed-out job failed, with the job beside it", async () => {
      const r = await driveTimedOut(
        [{ ...check("gates", "failure", 40), started: LATER }, timedOutTests],
        [workflowRun(40, "cancelled")],
      );
      exits(r, CI_REPAIR_SPENT_EXIT);
      expect(r.stderr).toContain(
        `TASK=ci-repair RUNS=[40] DETAIL=[gates, tests; timed out: ${TIMED_OUT} (timeout-minutes)]`,
      );
      expect(r.stderr).not.toContain("once-per-head re-run");
    });

    it("names it beside a failure in a run that was not cancelled", async () => {
      const r = await driveTimedOut(
        [{ ...check("lint", "failure", 41), started: LATER }, timedOutTests],
        [
          workflowRun(40, "cancelled"),
          { ...workflowRun(41, "failure"), workflow_id: 8 },
        ],
      );
      exits(r, CI_REPAIR_SPENT_EXIT);
      expect(r.stderr).toContain(
        `TASK=ci-repair RUNS=[40 41] DETAIL=[lint, tests; timed out: ${TIMED_OUT} (timeout-minutes)]`,
      );
    });

    it("names it beside another failure in the same failed run", async () => {
      const r = await driveTimedOut(
        [{ ...check("lint", "failure", 40), started: LATER }, timedOutTests],
        [workflowRun(40, "failure")],
      );
      exits(r, CI_REPAIR_SPENT_EXIT);
      expect(r.stderr).toContain(
        `TASK=ci-repair RUNS=[40] DETAIL=[lint, tests; timed out: ${TIMED_OUT} (timeout-minutes)]`,
      );
    });
  },
);

describe("the proof announce-merge-ready relies on", () => {
  /** `final-ready --require-success` on a head with these checks and runs. */
  function finalReady(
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
    return Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "ci-hold.ts"),
        "final-ready",
        "999",
        "--expect-head",
        scratchClean.head,
        "--require-success",
      ),
      {
        cwd: scratchClean.dir,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          JIG_OVERLAY: noHoldOverlay(dir),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
  }

  it("holds for a required check whose cancelled run was replaced", async () => {
    // The cancelled check has the newest id for its name: only the workflow
    // runs say it no longer counts.
    await expectSpawnExited(
      finalReady(
        [check("tests", "cancelled", 40), check("tests", "success", 41)],
        [workflowRun(40, "cancelled"), workflowRun(41, "success")],
      ),
      0,
    );
  });

  it("does not certify a retained success while another run is being re-run", async () => {
    await expectSpawnExited(
      finalReady(
        [check("tests", "failure", 40), check("tests", "success", 41)],
        [
          {
            ...workflowRun(40, "failure", "pull_request", LATER),
            status: "queued",
            conclusion: null,
            run_attempt: 2,
          },
          {
            ...workflowRun(
              41,
              "success",
              "pull_request",
              "2026-09-10T10:02:00Z",
            ),
            run_attempt: 2,
          },
        ],
      ),
      4,
    );
  });

  it("does not hold for a required check cancelled with no successor", async () => {
    await expectSpawnExited(
      finalReady(
        [check("tests", "cancelled", 40)],
        [workflowRun(40, "cancelled")],
      ),
      4,
    );
  });
});

describe.skipIf(skipLongDriveFixture)("the CI hold", () => {
  it("parks after release rather than replaying a run created under the hold", async () => {
    // The drive owns the hold and releases it, and no run answers the release:
    // the cancelled required check stays the newest for its name beside the
    // green under it. That must end neither converged nor in a repair.
    const { dir, stateDir } = writeFixture({
      threads: [],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
      ciHeld: true,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM, check("tests", "cancelled", 40)],
      workflowRuns: [
        workflowRun(40, "cancelled", "pull_request", "2026-09-10T09:59:30Z"),
      ],
    });
    writeFileSync(
      join(dir, "timeline.json"),
      JSON.stringify([
        {
          node_id: "LE_1",
          event: "labeled",
          label: { name: "ci:hold" },
          actor: { login: "drive-user" },
          created_at: "2026-09-10T09:59:00Z",
        },
      ]),
    );
    const seeded = await state(
      stateDir,
      [
        "set-ci-hold",
        "999",
        "--set",
        "held",
        "--event-id",
        "LE_1",
        "--head",
        scratchClean.head,
        "--actor-name",
        "drive-user",
        "--created-at",
        "2026-09-10T09:59:00Z",
        "--check-run-watermark",
        "10000",
      ],
      scratchClean.dir,
    );
    expectSpawnExit(seeded, 0);
    rmSync(join(scratchClean.dir, ".context"), {
      recursive: true,
      force: true,
    });
    await seedRecovery(dir, stateDir, false);
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--keep-draft", "--no-head-sync", "--", ...PASS_RUNS],
      undefined,
      {
        env: {
          DRIVE_PR_FINAL_CI_WITNESS_POLLS: "1",
          JIG__dispatch__person: "drive-user",
        },
      },
    );
    exits(r, 8);
    expect(r.stderr).toContain("CI hold label removed");
    expect(r.stderr).toContain("created under the CI hold");
    expectNoRepairPass(r.stderr);
  });

  it("never tells a repair pass to re-run a run created under the hold's label", async () => {
    // `unit` failed in a held run and `lint` in a run after the release. A
    // re-run replays the event that carried the label, so only the second may
    // be named. The hold's own overlay and a settled release of it.
    const { dir, stateDir } = writeFixture({
      threads: [],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
      checkRuns: [
        REVIEWER_RUN,
        DORMANT_ARM,
        check("lint", "failure", 42, "2026-09-10T10:05:00Z"),
        check("unit", "failure", 41, OPENED),
      ],
      workflowRuns: [
        workflowRun(41, "failure", "pull_request", OPENED),
        workflowRun(42, "failure", "pull_request", "2026-09-10T10:05:00Z"),
      ],
    });
    writeFileSync(
      join(dir, "timeline.json"),
      JSON.stringify(
        [
          ["LE_1", "labeled", "2026-09-10T09:59:00Z"],
          ["LE_2", "unlabeled", "2026-09-10T10:04:00Z"],
        ].map(([node_id, event, created_at]) => ({
          node_id,
          event,
          label: { name: "ci:hold" },
          actor: { login: "drive-user" },
          created_at,
        })),
      ),
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--keep-draft", "--no-head-sync", "--", ...PASS_RUNS],
      undefined,
      {
        env: {
          JIG_OVERLAY: noRetryFixtureOverlay(dir),
          DRIVE_PR_CI_REPAIR_ROUNDS: "1",
        },
      },
    );
    expect(r.stderr).toContain("TASK=ci-repair RUNS=[42]");
  });
});
