import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import {
  AFTER_READY,
  converged,
  draftSkip,
  drive,
  readyEvent,
  replace,
  result,
  runsWith,
  SKIPPER,
  skipperRun,
} from "./ready-reviewers-fixture.ts";

useDrivePrSuite();

describe("a drive that marks a draft Ready waits for the reviewers that skip drafts", () => {
  it("stops at once when the reviewer answers that it will not review the head", async () => {
    const r = await drive(
      converged({
        isDraft: false,
        checkRuns: runsWith(
          skipperRun(AFTER_READY, {
            conclusion: "skipped",
            title: "Review skipped: manual review required",
          }),
        ),
      }),
      {
        apps: [SKIPPER],
        before: (dir) =>
          replace(dir, "timeline.json", JSON.stringify(readyEvent)),
      },
    );
    expectSpawnExit(result(r), 4);
    expect(r.stderr).toContain("Waiting brings no review");
    expect(r.stderr).not.toContain("waiting for the reviewers");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("converges as before when no reviewer is named", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [],
      wait: "0",
    });
    expectSpawnExit(result(r), 0);
    expect(r.stderr).not.toContain("re-run");
    // The fixture's base policy cannot be read, which the drive says rather
    // than let it pass for a policy that names nobody.
    expect(r.stderr).toContain("names no reviewer to wait for");
  }, 120_000);

  it("converges as before on a draft the drive keeps", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      wait: "0",
      args: ["--keep-draft"],
    });
    expectSpawnExit(result(r), 0);
    expect(existsSync(join(r.dir, "ready-calls"))).toBe(false);
  }, 120_000);
});
