/**
 * The one carried-backlog verification pass a head gets, kept in the drive
 * database so a re-arm does not dispatch another. Claimed before the pass
 * starts, so a driver that dies inside it leaves the claim spent, and given
 * back when no pass started or the dispatched pass ended at a provider wall
 * or a tool permission.
 */
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import { driveDb } from "./db.ts";
import { canonicalPr, resolveStateDir } from "./store.ts";

/** Whether this call took the head's claim; false when it was already taken. */
export async function claimBacklogVerification(
  pr: string,
  head: string,
): Promise<boolean> {
  const drive = driveDb(await resolveStateDir());
  return (
    drive.db
      .query(
        "INSERT OR IGNORE INTO backlog_verification (clone, pr, head, at) VALUES (?, ?, ?, ?) RETURNING head",
      )
      .get(drive.clone, canonicalPr(pr), head, currentMs()) !== null
  );
}

/** Give back a claim for a pass that can safely be retried. */
export async function releaseBacklogVerification(
  pr: string,
  head: string,
): Promise<void> {
  const drive = driveDb(await resolveStateDir());
  drive.db.run(
    "DELETE FROM backlog_verification WHERE clone = ? AND pr = ? AND head = ?",
    [drive.clone, canonicalPr(pr), head],
  );
}
