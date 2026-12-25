import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_LOUD } from "./drive-loop-harness.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import {
  adopt,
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
  writeFixture,
} from "./ready-reviewers-fixture.ts";

useDrivePrSuite();

describe("a drive that marks a draft Ready waits for the reviewers that skip drafts", () => {
  it("does not converge while a named reviewer never reports", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      wait: "1",
    });
    expectSpawnExit(result(r), 4);
    expect(readFileSync(join(r.dir, "ready-calls"), "utf8").trim()).toBe("999");
    expect(r.stderr).toContain(SKIPPER);
    expect(r.stderr).toContain("DRIVE_PR_READY_REVIEW_WAIT");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("stops on the first missing report when the wait is 0", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      wait: "0",
    });
    expectSpawnExit(result(r), 4);
    expect(r.stderr).not.toContain("waiting for");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("converges once the reviewer reports with nothing to fix", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      during: async (dir, waiting) => {
        await waiting();
        replace(dir, "timeline.json", JSON.stringify(readyEvent));
        adopt(
          dir,
          writeFixture(
            converged({
              checkRuns: runsWith(skipperRun(AFTER_READY)),
            }),
          ),
          "check-runs.json",
        );
      },
    });
    expectSpawnExit(result(r), 0);
    expect(r.stderr).toContain("converged after");
  }, 120_000);

  it("works the findings the reviewer posts, and does not converge while they are open", async () => {
    const withFinding = writeFixture(
      converged({
        threads: [{ id: "PRRT_late", path: "a.ts", bot: true }],
        checkRuns: runsWith(skipperRun(AFTER_READY)),
      }),
    );
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      pass: PASS_LOUD,
      args: ["--max-rounds", "1"],
      during: async (dir, waiting) => {
        await waiting();
        replace(dir, "timeline.json", JSON.stringify(readyEvent));
        adopt(dir, withFinding, "check-runs.json");
        adopt(dir, withFinding, "threads.json");
      },
    });
    expectSpawnExit(result(r), 6);
    expect(r.stderr).toContain("RAN_THE_PASS");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);
});
