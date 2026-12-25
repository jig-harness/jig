import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { readProbeStop } from "../../../packages/harness/src/skills/drive-pr/lib/status/probe-stop.ts";
import {
  REVIEWER_RUN,
  DORMANT_ARM,
  scratchClean,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { FAILING_RUN, PASS_LOUD, PASS_TASK } from "./drive-loop-harness.ts";
import { runDrive } from "./scratch-policy.ts";
import { NO_REPAIR } from "./final-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

describe("drive.ts loop control", () => {
  it("stops for /fix-ci when the PR-open full-CI witness completed red", async () => {
    const r = await runDrive(
      {
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
      },
      ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
      undefined,
      { env: NO_REPAIR },
    );
    expect(r.stderr).toContain("stopping for /fix-ci");
    expect(r.exitCode).toBe(1);
    const probe = readProbeStop(r.stderr);
    expect(probe?.reason).toContain("failing:");
    expect(probe?.failure).toBeUndefined();
    expect(r.stderr).not.toContain("RAN_THE_PASS");
  });

  it("runs a CI-repair pass on a red final verdict instead of stopping", async () => {
    const r = await runDrive(
      {
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
      },
      [
        "--keep-draft",
        "--no-head-sync",
        "--max-rounds",
        "1",
        "--",
        ...PASS_TASK,
      ],
      undefined,
      { env: { DRIVE_PR_CI_REPAIR_ROUNDS: "1" } },
    );
    // The pass ran, and it ran as a REPAIR: the task and the failing check
    // names both reached it. Without the detail a /fix-ci pass has no idea
    // which checks to chase.
    expect(r.stderr).toContain("TASK=ci-repair");
    expect(r.stderr).toContain("DETAIL=code-quality-and-build");
    expect(r.stderr).toContain("Running CI-repair pass 1/1");
  });

  it("uses the drive stage's tier for CI repair without passing the stage variable to the agent", async () => {
    const programs = mkdtempSync(join(tmpdir(), "jig-ci-repair-model-"));
    try {
      writeFileSync(
        join(programs, "claude"),
        `#!/bin/sh\nprintf '%s model=%s stage=%s\\n' "$DRIVE_PR_ROUND_TASK" "$2" "\${DRIVE_PR_ROUTING_STAGE-unset}" >&2\nexit 1\n`,
        { mode: 0o755 },
      );
      const r = await runDrive(
        {
          threads: [],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
        },
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          "claude",
          "-p",
          "/jig:drive-pr 999",
        ],
        undefined,
        {
          extraBinDir: programs,
          env: {
            DRIVE_PR_CI_REPAIR_ROUNDS: "1",
            DRIVE_PR_QUOTA_NO_SPAWN_PREP: "1",
            DRIVE_PR_ROUTING_STAGE: "rearm",
            JIG__ROUTING__SUBAGENTS: '{"ci_repair":{"claude-code":"simple"}}',
            JIG__ROUTING__STAGES:
              '{"rearm":{"models":{"claude-code":{"simple":"opus","standard":"opus"}}}}',
          },
        },
      );
      expectSpawnExit({ ...r, stdout: null }, CI_REPAIR_SPENT_EXIT);
      expect(r.stderr).toContain("ci-repair model=opus stage=unset");
      expect(r.stderr).toContain(
        "routing.stages.rearm.models.claude-code.simple",
      );
    } finally {
      rmSync(programs, { recursive: true, force: true });
    }
  });
});
