import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { skipLongDriveFixture } from "./drive-loop-harness.ts";
import {
  exits,
  LATER,
  workflowRun,
  check,
  driveTimedOut,
  TIMED_OUT,
} from "./cancelled-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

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
