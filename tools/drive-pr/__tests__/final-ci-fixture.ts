/**
 * Shared fixtures for the drive-pr final-CI test files: a red final verdict,
 * the CI-repair round and its budget, the diagnosing repair, and the
 * unlabel-triggered witness.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  REVIEWER_RUN,
  DORMANT_ARM,
  scratchClean,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { FAILING_RUN, PASS_TASK } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

export const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

// A red final verdict is a REPAIR round before it is a stop, so
// every pre-existing "stops for /fix-ci" expectation pins the
// budget-exhausted fallback explicitly (`DRIVE_PR_CI_REPAIR_ROUNDS=0`)
// rather than relying on a default that no longer stops on the first red.
export const NO_REPAIR = { DRIVE_PR_CI_REPAIR_ROUNDS: "0" };

// A diagnosing drive runs a repair round and then the diagnosing round,
// each a chain of driver helpers spawned under the CI shard's parallel
// files. The receipt rules themselves are unit tests in
// ci-diagnosis-receipt.test.ts; these pin the drive's wiring around them.
export const DIAGNOSING_DRIVE_TIMEOUT = 120_000;

export const failingHead = (head: string) => ({
  threads: [],
  head,
  reviewedSha: head,
  checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
});
export const diagnosisPass = (action: string) => [
  "sh",
  "-ec",
  `# pass for 999
  if [ "$DRIVE_PR_ROUND_TASK" != ci-diagnose ]; then exit 0; fi
  printf '%s\\n' '{"diagnosis":"The local gate skipped the CI comparison.","issue":"#42"}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"
  ${action}`,
];
export const driveWithDiagnosis = ["--keep-draft", "--no-head-sync", "--"];
export const oneRepair = { DRIVE_PR_CI_REPAIR_ROUNDS: "1" };

/** A converged red head, driven with `drive.ci_repair_rounds: <rounds>` (1 by default) in the configuration. */
export async function driveWithRepairSetting(
  env: Record<string, string>,
  rounds = "1",
) {
  const { dir, stateDir } = writeFixture({
    threads: [],
    head: scratchClean.head,
    reviewedSha: scratchClean.head,
    checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
  });
  // The suite's own configuration, with the setting added to its section.
  const overlay = join(dir, "repair-rounds.yaml");
  const base = readFileSync(
    join(import.meta.dir, "fixtures", "overlay.yaml"),
    "utf8",
  );
  writeFileSync(
    overlay,
    base.replace(/^drive:\n/m, `drive:\n  ci_repair_rounds: ${rounds}\n`),
  );
  return runDriveIn(
    dir,
    stateDir,
    ["--keep-draft", "--no-head-sync", "--", ...PASS_TASK],
    undefined,
    { env: { JIG_OVERLAY: overlay, ...env } },
  );
}
