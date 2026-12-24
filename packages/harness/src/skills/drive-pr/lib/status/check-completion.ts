/**
 * Pending, unsettled, and completed non-reviewer CI check names, separated by
 * source (check runs vs legacy commit statuses) so callers can test required
 * checks with exact check-run names and case-insensitive commit-status
 * contexts.
 */
import {
  type CommitStatus,
  isAbortedStatus,
  isFailingStatus,
} from "../../../../shared/ci-status.ts";
import type { CheckRun } from "./commit-observations.ts";
import {
  type WithoutSupersededOptions,
  type WorkflowRun,
  withoutSuperseded,
} from "./workflow-runs.ts";

/** Non-skipped runs in `newest`'s `(app, name)` group, oldest first. */
export function nonSkippedRunsOf(
  counted: readonly CheckRun[],
  newest: CheckRun,
): CheckRun[] {
  return counted
    .filter(
      (r) =>
        r.app === newest.app &&
        r.name === newest.name &&
        r.conclusion !== "skipped",
    )
    .sort((a, b) => a.id - b.id);
}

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
 * Legacy commit-status contexts that remain unsettled (pending or aborted);
 * `null` when unread.
 */
export function unsettledStatusNames(
  statuses: CommitStatus[] | null,
): string[] | null {
  if (statuses === null) return null;
  return [
    ...new Set(
      statuses
        .filter((s) => s.state === "pending" || isAbortedStatus(s))
        .map((s) => s.context),
    ),
  ];
}

/**
 * Partition non-reviewer check-run names into completed and unsettled sets.
 * A name is completed only when every `(app, name)` group has a non-skipped,
 * non-cancelled completed result and is absent from `unsettled` (pending,
 * rerunning, or cancelled across both the main and later-attempt readings).
 * Every name in `unsettled` or with any incomplete/cancelled/skip-only group
 * is reported as unsettled. Both fields are `null` when check runs or their
 * workflow runs could not be read. An unread workflow may be rerunning a job
 * whose check run still shows the previous attempt's conclusion.
 */
export function checkRunCompletionFrom(
  ownRuns: readonly CheckRun[],
  runsUnreadable: boolean,
  workflowRuns: readonly WorkflowRun[] | null,
  unsettled: ReadonlySet<string>,
  latestGroups: readonly CheckRun[],
  supersededOpts?: WithoutSupersededOptions,
): { completed: string[] | null; unsettled: string[] | null } {
  if (runsUnreadable || workflowRuns === null)
    return { completed: null, unsettled: null };
  const counted = withoutSuperseded([...ownRuns], workflowRuns, supersededOpts);
  const completedByName = new Map<string, boolean>();
  for (const newest of latestGroups) {
    const lastRan = nonSkippedRunsOf(counted, newest).at(-1);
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
  const completed: string[] = [];
  const unsettledNames = new Set(unsettled);
  for (const [name, done] of completedByName) {
    if (done) completed.push(name);
    else unsettledNames.add(name);
  }
  return { completed, unsettled: [...unsettledNames] };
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
