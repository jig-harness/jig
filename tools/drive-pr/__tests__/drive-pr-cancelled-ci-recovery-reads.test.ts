import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import {
  binDir,
  DORMANT_ARM,
  gitCleanEnv,
  REVIEWER_RUN,
  SCRIPTS,
  scratchClean,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { skipLongDriveFixture } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";
import {
  exits,
  writeFixture,
  PASS_RUNS,
  LATER,
  workflowRun,
  check,
  noHoldOverlay,
  driveConverged,
  writeForgeFails,
  READ_ENV,
  seedRecovery,
  expectNoRepairPass,
} from "./cancelled-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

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
