import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scratchClean, useDrivePrSuite } from "./drive-pr-harness.ts";
import { PASS_LOUD } from "./drive-loop-harness.ts";
import {
  AFTER_READY,
  BEFORE_READY,
  converged,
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
  it("waits again on an already-Ready pull request whose reviewer has not run since Ready", async () => {
    const f = converged({
      isDraft: false,
      checkRuns: runsWith(skipperRun(BEFORE_READY)),
    });
    const stale = await drive(f, {
      apps: [SKIPPER],
      wait: "1",
      before: (dir) =>
        replace(dir, "timeline.json", JSON.stringify(readyEvent)),
    });
    expectSpawnExit(result(stale), 4);
    expect(stale.stderr).toContain(SKIPPER);
    expect(stale.stderr).not.toContain("converged after");
    expect(existsSync(join(stale.dir, "ready-calls"))).toBe(false);
  }, 120_000);

  it("converges once when the reviewer already ran since Ready, after one re-gate", async () => {
    const r = await drive(
      converged({
        isDraft: false,
        checkRuns: runsWith(skipperRun(AFTER_READY)),
      }),
      {
        apps: [SKIPPER],
        wait: "1",
        before: (dir) =>
          replace(dir, "timeline.json", JSON.stringify(readyEvent)),
      },
    );
    expectSpawnExit(result(r), 0);
    // The reviewer could have completed between the converged gate and this
    // check, so the first positive observation gates once more.
    expect(r.stderr).toContain("gating once more to read what they posted");
    expect(r.stderr).toContain("converged after");
  }, 120_000);

  it("fails closed when the base policy cannot be read and no trusted list names the reviewers", async () => {
    const r = await drive(
      converged({
        isDraft: false,
        checkRuns: runsWith(skipperRun(AFTER_READY)),
      }),
      {
        apps: null,
        wait: "1",
        // The unreadable read retries at drive-status's poll interval; pace
        // those retries so this case is not two 30-second sleeps.
        args: ["--interval", "1"],
        env: { DRIVE_PR_STATUS_MIN_INTERVAL: "1" },
        before: (dir) =>
          replace(dir, "timeline.json", JSON.stringify(readyEvent)),
      },
    );
    expectSpawnExit(result(r), 1);
    expect(r.stderr).toContain("fails closed");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("does not converge over a named secondary reviewer's summary-only findings", async () => {
    const body = readFileSync(
      join(
        import.meta.dir,
        "fixtures",
        "coderabbit",
        "current-outside-diff.md",
      ),
      "utf8",
    );
    const r = await drive(
      converged({
        isDraft: false,
        checkRuns: runsWith(skipperRun(AFTER_READY)),
        reviews: [
          {
            id: 1,
            user: { login: "coderabbitai[bot]" },
            state: "COMMENTED",
            commit_id: scratchClean.head,
            submitted_at: AFTER_READY,
            body,
          },
        ],
      }),
      {
        apps: [SKIPPER],
        pass: PASS_LOUD,
        args: ["--max-rounds", "1"],
        before: (dir) =>
          replace(dir, "timeline.json", JSON.stringify(readyEvent)),
      },
    );
    expectSpawnExit(result(r), 6);
    expect(r.stderr).toContain("RAN_THE_PASS");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);
});
