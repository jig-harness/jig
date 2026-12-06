/** A paused pickup must give its unused launch slot back to eligible work. */
import type { LaunchRecord } from "../launches.ts";
import { inTransaction, stateDb } from "../state.ts";
import { expeditedPickup } from "../red-base.ts";
import { replaceStewardEffect, stewardRecords } from "../steward.ts";
import type { DispatchSection, RepoReport, WantedItem } from "../types.ts";
import { type ApplyState, dropPendingRecord, replayable } from "./launch.ts";

export function releaseRedBaseReservations(
  state: ApplyState,
  slug: string,
  report: RepoReport,
  section: DispatchSection,
  wanted: readonly WantedItem[],
): void {
  if (report.redBase === undefined) return;
  const expedited = new Set(
    wanted
      .filter((item) => expeditedPickup(section, item.queueIssue?.priority))
      .map((item) => item.key),
  );
  for (const record of replayable(state, slug, ["pickup"])) {
    if (record.item === null) continue;
    // A batch's expedition is its target's, never its members' own, so the
    // reservation of a batch record waits or goes with its target item.
    if (
      record.relaunchOf === undefined &&
      record.stewardResume === undefined &&
      expedited.has(record.item)
    )
      continue;
    if (releaseReservation(state, record, report)) {
      report.launches.push({
        target: record.item,
        action: "pickup",
        account: record.account,
        record: null,
        outcome: "waits",
        detail: `released pending launch ${record.id}: ${report.redBase}`,
      });
    }
  }
}

function releaseReservation(
  state: ApplyState,
  record: LaunchRecord,
  report: RepoReport,
): boolean {
  if (record.stewardResume === undefined)
    return dropPendingRecord(state, record);
  return inTransaction(stateDb(state.root), () => {
    const steward = stewardRecords(record.repo, state.root).find(
      (row) => row.effect === record.id,
    );
    if (!dropPendingRecord(state, record)) return false;
    if (
      steward !== undefined &&
      !replaceStewardEffect(steward.id, record.id, null, state.root)
    )
      report.unplaced.push({
        target: record.item ?? "base branch",
        record: "runtime",
        reason: `pending launch ${record.id} was released, but its steward resume could not be returned to the queue`,
      });
    return true;
  });
}
