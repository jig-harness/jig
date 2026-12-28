import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import {
  AFTER_READY,
  converged,
  draftSkip,
  drive,
  result,
  runsWith,
  SKIPPER,
  skipperRun,
} from "./ready-reviewers-fixture.ts";

useDrivePrSuite();

describe("a drive that marks a draft Ready waits for the reviewers that skip drafts", () => {
  it("treats a Ready mark the timeline has not shown yet as not reported", async () => {
    // The reviewer's run is newer than anything, but the timeline has no
    // ready_for_review event: right after this drive's own mark that is the
    // forge lagging, not a pull request that never was a draft.
    const r = await drive(
      converged({ checkRuns: runsWith(skipperRun(AFTER_READY)) }),
      { apps: [SKIPPER], wait: "1" },
    );
    expectSpawnExit(result(r), 4);
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("never converges when the timeline cannot be read", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      wait: "1",
      during: (dir) => writeFileSync(join(dir, "timeline-unreachable"), ""),
    });
    expectSpawnExit(result(r), 1);
    expect(r.stderr).toContain("could not be read to have reported");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);
});
