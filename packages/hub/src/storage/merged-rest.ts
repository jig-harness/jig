// Scope: an issue that stays open after a pull request for it was merged: when a
// person may start the rest of it, and that nothing starts it by itself.
import type { Queries } from "./connection.ts";
import { followupState } from "./followup.ts";
import { adoptedMerges, coveringPulls } from "./pull-takeover.ts";

/** Whether what a merge left of its issue may be started. The follow-up of the
 * merge can still close the issue, so the rest waits until that is done, or
 * until the Hub has left it to a person. */
export function restMayStart(
  tx: Queries,
  pullId: string,
  nowMs: number,
): boolean {
  const kind = followupState(tx, pullId, nowMs)?.kind;
  return kind === "done" || kind === "person";
}

/** Whether a pull request that was handed over keeps this issue from starting.
 * After its merge, only a person may start the rest. */
export function takeoverInTheWay(
  tx: Queries,
  issue: string,
  nowMs: number,
  isAutomatic: boolean,
): boolean {
  const pulls = coveringPulls(tx, issue);
  return isAutomatic
    ? pulls.length > 0
    : pulls.some((pullId) => !restMayStart(tx, pullId, nowMs));
}

/** Whether a listed author's merge left a rest of this issue that a person may
 * ask for, which is once the follow-up of each such merge is over. */
export function adoptedRestMayStart(
  tx: Queries,
  issue: string,
  nowMs: number,
): boolean {
  const merges = adoptedMerges(tx, issue);
  return (
    merges.length > 0 &&
    merges.every((pullId) => restMayStart(tx, pullId, nowMs))
  );
}
