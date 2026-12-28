import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { skipLongDriveFixture } from "./drive-loop-harness.ts";
import {
  exits,
  LATER,
  workflowRun,
  check,
  driveConverged,
  expectNoRepairPass,
} from "./cancelled-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

describe.skipIf(skipLongDriveFixture)("drive.ts on cancelled checks", () => {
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
