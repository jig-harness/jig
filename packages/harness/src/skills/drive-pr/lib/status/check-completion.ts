/**
 * Pending and completed non-reviewer CI check names, separated by source
 * (check runs vs legacy commit statuses) so callers can test required checks
 * with exact check-run names and case-insensitive commit-status contexts.
 */
import {
  type CommitStatus,
  isFailingStatus,
} from "../../../../shared/ci-status.ts";
import type { CheckRun } from "./commit-observations.ts";
import { type WorkflowRun, withoutSuperseded } from "./workflow-runs.ts";

/** Names from `pending`, deduplicated, or `null` when runs could not be read. */
export function pendingCheckRunNamesFrom(
  pending: readonly CheckRun[],
  runsUnreadable: boolean,
  extraPending: readonly string[] = [],
): string[] | null {
  if (runsUnreadable) return null;
  return [...new Set([...pending.map((r) => r.name), ...extraPending])];
}

/** Legacy commit-status contexts in state `pending`; `null` when unread. */
export function pendingStatusNames(
  statuses: CommitStatus[] | null,
): string[] | null {
  if (statuses === null) return null;
  return statuses.filter((s) => s.state === "pending").map((s) => s.context);
}

/**
 * Non-reviewer check-run names whose every `(app, name)` group has a
 * non-skipped, non-cancelled completed result and no pending or cancelled run.
 * A trailing `skipped` run behind a completed non-cancelled run still counts
 * as completed, while a check with only `skipped` runs does not. `null` when
 * the check runs could not be read.
 */
export function completedCheckRunNamesFrom(
  ownRuns: readonly CheckRun[],
  runsUnreadable: boolean,
  workflowRuns: readonly WorkflowRun[] | null,
  unsettled: ReadonlySet<string>,
  latestGroups: readonly CheckRun[],
): string[] | null {
  if (runsUnreadable) return null;
  const counted = withoutSuperseded([...ownRuns], workflowRuns);
  const completedByName = new Map<string, boolean>();
  for (const newest of latestGroups) {
    const ran = counted
      .filter(
        (r) =>
          r.app === newest.app &&
          r.name === newest.name &&
          r.conclusion !== "skipped",
      )
      .sort((a, b) => a.id - b.id);
    const lastRan = ran.at(-1);
    const groupDone =
      !unsettled.has(newest.name) &&
      lastRan !== undefined &&
      lastRan.status === "completed" &&
      lastRan.conclusion !== null &&
      lastRan.conclusion !== "cancelled";
    completedByName.set(
      newest.name,
      (completedByName.get(newest.name) ?? true) && groupDone,
    );
  }
  return [...completedByName.entries()]
    .filter(([, done]) => done)
    .map(([name]) => name);
}

/** Legacy commit-status contexts that completed with success or failure (neither pending nor aborted); `null` when unread. */
export function completedStatusNames(
  statuses: CommitStatus[] | null,
): string[] | null {
  if (statuses === null) return null;
  return statuses
    .filter((s) => s.state === "success" || isFailingStatus(s))
    .map((s) => s.context);
}
