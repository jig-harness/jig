/**
 * drive-pr suite: the `--pass-timeout` flag a dispatcher launch passes (the
 * launching account's own pass deadline) reaches every pass the drive spawns:
 * a review pass sees it as `$DRIVE_PR_PASS_TIMEOUT`, and a `ci-repair` pass
 * is stopped at it, whatever deadline the drive's own environment carried.
 * Shared fixtures live in drive-pr-harness.ts and drive-loop-harness.ts.
 */

import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import {
  DORMANT_ARM,
  REVIEWER_RUN,
  scratchClean,
  writeFixture as rawFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { FAILING_RUN } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

useDrivePrSuite();

/** The deadline in the drive's inherited environment, which the flag must override. */
const INHERITED = { DRIVE_PR_PASS_TIMEOUT: "99" };

describe("drive.ts --pass-timeout", () => {
  it("sets the deadline a review pass runs under, over the inherited one", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [
        {
          id: "PRRT_deadline_probe",
          path: "a.ts",
          bot: true,
          comments: [{ author: "example-review[bot]", bot: true, body: "x" }],
        },
      ],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--max-rounds",
        "1",
        "--pass-timeout",
        "10800",
        "--",
        "sh",
        "-c",
        'echo "pass for 999: DEADLINE=[$DRIVE_PR_PASS_TIMEOUT]" >&2; exit 0',
      ],
      undefined,
      { env: INHERITED },
    );
    expect(r.stderr).toContain("DEADLINE=[10800]");
  }, 120_000);

  it("stops a ci-repair pass at the flag's deadline, not the inherited one", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--keep-draft",
        "--no-head-sync",
        "--pass-timeout",
        "2",
        "--",
        "sh",
        "-c",
        ': pass for 999; echo "TASK=$DRIVE_PR_ROUND_TASK" >&2; trap \'echo "TERMED $DRIVE_PR_ROUND_TASK" >&2; exit 143\' TERM; sleep 60 & wait',
      ],
      undefined,
      { env: { ...INHERITED, DRIVE_PR_CI_REPAIR_ROUNDS: "1" } },
    );
    expect(r.stderr).toContain("TERMED ci-repair");
    expectSpawnExit({ ...r, stdout: null }, CI_REPAIR_SPENT_EXIT);
  }, 180_000);
});
