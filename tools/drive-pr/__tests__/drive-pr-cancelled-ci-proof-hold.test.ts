import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import {
  binDir,
  type CheckRunFixture,
  DORMANT_ARM,
  gitCleanEnv,
  REVIEWER_RUN,
  SCRIPTS,
  scratchClean,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { skipLongDriveFixture, state } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";
import {
  exits,
  writeFixture,
  PASS_RUNS,
  OPENED,
  LATER,
  workflowRun,
  check,
  noHoldOverlay,
  noRetryFixtureOverlay,
  seedRecovery,
  expectNoRepairPass,
} from "./cancelled-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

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
