/** Record CI retries and charged repairs in the state mirrored to the drive ledger. */
import type { Report } from "../finish-round-report.ts";
import { unheldCiRepairDetail } from "../state/ci-actions.ts";
import { runDriveState } from "../state/client.ts";

type DriveStateRunner = typeof runDriveState;

export async function recordCiAttempt(
  pr: string,
  action: "rerun" | "repair",
  detail: string,
  runState: DriveStateRunner = runDriveState,
): Promise<boolean> {
  const result = await runState(["record-event", pr], {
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
async function recordUnheldCiRepair(
  pr: string,
  report: Report,
  runState: DriveStateRunner = runDriveState,
): Promise<boolean> {
  if (report.ciHoldOutcome === "required-check-failed")
    return recordCiAttempt(
      pr,
      "repair",
      unheldCiRepairDetail(report.head),
      runState,
    );
  return true;
}

/**
 * Record a landed unheld CI repair push on `report.ciRepairRecorded` right
 * after the push. When the initial write fails, `stampHeldAfterPush` retries
 * the repair record atomically inside `stamp-held`.
 */
export async function recordUnheldRepairAfterPush(
  pr: string,
  report: Report,
  runState: DriveStateRunner = runDriveState,
): Promise<void> {
  if (report.ciHoldOutcome !== "required-check-failed") return;
  const recorded = await recordUnheldCiRepair(pr, report, runState);
  report.ciRepairRecorded = recorded;
  if (!recorded)
    console.error(
      `finish-round: the unheld repair push landed on ${report.head}, but its CI repair event could not be recorded yet — retrying atomically with stamp-held.`,
    );
}

/**
 * Run `stamp-held` after a push, piggybacking `--unheld-ci-repair` when an
 * earlier post-push repair write failed so the stamp and the repair record
 * land atomically in one state-store update.
 */
export async function stampHeldAfterPush(
  pr: string,
  report: Report,
  timeoutSec: number,
  runState: DriveStateRunner = runDriveState,
) {
  const retryingRepair = report.ciRepairRecorded === false;
  const args = [
    "stamp-held",
    pr,
    "--sha",
    report.head,
    ...(retryingRepair ? ["--unheld-ci-repair"] : []),
  ];
  const res = await runState(args, { stderr: "inherit", timeoutSec });
  if (res.code === 0 && retryingRepair) {
    report.ciRepairRecorded = res.stdout
      .split(/\r?\n/)
      .includes("ciRepairRecorded=true");
  }
  return res;
}

/** Emit the recovery line on stderr when the round exits without the owed repair record. */
export function warnMissingUnheldCiRepair(report: Report): void {
  if (report.ciRepairRecorded !== false) return;
  console.error(
    `finish-round: the unheld repair push landed on ${report.head}, but its CI repair event was not recorded in the drive ledger — record it with drive-state.ts record-event once the state store answers.`,
  );
}
