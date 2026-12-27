import { describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  DORMANT_ARM,
  REVIEWER_RUN,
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
  seedRecovery,
  expectNoRepairPass,
} from "./cancelled-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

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
});
