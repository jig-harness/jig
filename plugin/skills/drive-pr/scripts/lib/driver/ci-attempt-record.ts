/** Record CI retries and charged repairs in the state mirrored to the drive ledger. */
import type { Report } from "../finish-round-report.ts";
import { run, tsArgv } from "../proc.ts";
import { driveState } from "./paths.ts";

export async function recordCiAttempt(
  pr: string,
  action: "rerun" | "repair",
  detail: string,
): Promise<boolean> {
  const result = await run(tsArgv(driveState, ["record-event", pr]), {
    stdin: JSON.stringify({ kind: "ci", cause: `${action}: ${detail}` }),
    stderr: "pipe",
    timeoutSec: 60,
  });
  if (result.code !== 0)
    console.error(
      `Could not record the CI ${action} in the ledger: ${result.stderr.trim()}`,
    );
  return result.code === 0;
}

/**
 * Record a landed, unheld repair separately from the other hold outcomes.
 * Whether the event landed: the caller of a `false` reports that the push
 * it describes already happened while the ledger's record of it did not —
 * the record is owed, never the push's undoing.
 */
export async function recordUnheldCiRepair(
  pr: string,
  report: Report,
): Promise<boolean> {
  if (report.ciHoldOutcome === "required-check-failed")
    return recordCiAttempt(
      pr,
      "repair",
      `required-check-failed: pushed ${report.head} without the CI hold`,
    );
  return true;
}
