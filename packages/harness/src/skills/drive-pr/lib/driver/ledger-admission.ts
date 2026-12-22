/** Guards for admission through the pull request's drive ledger. */
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import type { Ledger, LedgerSnapshot } from "../state/ledger.ts";
import { LIVENESS_READ_FAILED } from "../status/probe-stop.ts";
import { SINGLE_INSTANCE_LOCK_EXIT } from "./settings.ts";

/**
 * A ledger that cannot be read is not an absent one: it may name a running
 * driver, and a start without it would drive beside that driver with none of
 * the recorded round or parked state. A readable ledger posted after the
 * damaged one does not settle that: a lost creation race leaves exactly that
 * duplicate, and its state may differ from what the damaged one recorded.
 */
export function refuseDamaged(
  pr: string,
  ledger: Ledger | null,
  snapshot: LedgerSnapshot,
): void {
  const readableId = snapshot.canonical?.comment.id ?? Number.POSITIVE_INFINITY;
  if (!snapshot.malformed.some((c) => c.id < readableId)) return;
  const what =
    ledger === null
      ? "holds no ledger this drive can read"
      : "holds a ledger this drive cannot read ahead of the one it can";
  fail(
    1,
    `drive.ts: PR #${pr}'s drive ledger ${what}; not starting the drive, since whether another clone drives it is unknown.`,
    "Delete the damaged ledger comment and re-arm, or set DRIVE_PR_LEDGER=off to drive without the ledger.",
  );
}

/** A stopped scan is not evidence that the old pass is gone. */
export function refuseUnwitnessedClone(
  pr: string,
  ledger: Ledger | null,
  clone: string,
): void {
  if (
    ledger?.driver.probe?.state === LIVENESS_READ_FAILED &&
    ledger.driver.clone !== clone
  )
    fail(
      SINGLE_INSTANCE_LOCK_EXIT,
      `drive.ts: PR #${pr}'s driver stopped with an unanswered process scan: ${ledger.driver.probe.reason}.`,
      "Re-arm from the original clone on its host after the processes are gone or can be ruled out.",
    );
}
