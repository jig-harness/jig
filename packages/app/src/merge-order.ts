// Scope: in which order Merge suggests to take the pull requests that are
// ready, and what merging one would mean for the others. Nothing here decides
// whether a pull request may merge: the order only sorts what the Hub confirmed.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { type MergeStatus, mergeStatus } from "./merge-evidence.ts";

type Rows = ReadonlyMap<string, ViewerRowUpdate>;

export interface Candidate {
  readonly row: ViewerRowUpdate;
  readonly status: MergeStatus;
  /** As the tracker ranks it: 1 is urgent, null is unset. */
  readonly priority: number | null | undefined;
  readonly lines: number | undefined;
}

/** Whether `issue` is one that `pull` answers. Two trackers may use one key, so
 * the tracker counts wherever the Hub names it. */
function answers(pull: ViewerRowUpdate, issue: ViewerRowUpdate): boolean {
  const { issueKey, issueRef, repoId } = issue;
  if (issue.prNumber !== undefined || issueKey === undefined) return false;
  const linked = [
    ...(pull.linkedIssues ?? []),
    ...(pull.issueRef ? [pull.issueRef] : []),
  ];
  if (issueRef && linked.length)
    return linked.some(
      (link) =>
        link.trackerInstanceId === issueRef.trackerInstanceId &&
        link.namespace === issueRef.namespace &&
        link.issueId === issueRef.issueId,
    );
  return (
    repoId === pull.repoId &&
    (pull.issueKey === issueKey ||
      linked.some((link) => link.issueKey === issueKey))
  );
}

/** As the tracker ranks it: unset counts as the least urgent rank. */
const rank = (priority: number): number => priority || 5;

/** A pull request rarely has a priority of its own, so it takes that of the
 * most urgent issue it answers. */
function priorityOf(row: ViewerRowUpdate, rows: Rows) {
  if (row.priority != null) return row.priority;
  let found: Candidate["priority"] = row.priority;
  for (const issue of rows.values())
    if (
      issue.priority != null &&
      answers(row, issue) &&
      (found == null || rank(issue.priority) < rank(found))
    )
      found = issue.priority;
  return found;
}

export function candidate(
  row: ViewerRowUpdate,
  status: MergeStatus,
  rows: Rows,
): Candidate {
  const { additions, deletions } = row;
  return {
    row,
    status,
    priority: priorityOf(row, rows),
    lines:
      additions === undefined || deletions === undefined
        ? undefined
        : additions + deletions,
  };
}

/** Urgent first, then what is unset, then what is unknown. */
const place = ({ priority }: Candidate): number =>
  priority === undefined ? 6 : rank(priority ?? 0);

/** Which of the two goes first, and by what. Equals keep the Hub's order. */
export function compare(
  a: Candidate,
  b: Candidate,
): { readonly order: number; readonly by?: "priority" | "size" } {
  const priority = place(a) - place(b);
  if (priority) return { order: priority, by: "priority" };
  const size = (b.lines ?? -1) - (a.lines ?? -1);
  return size ? { order: size, by: "size" } : { order: 0 };
}

/** The suggestions of one visit. A pull request that stops being ready says so
 * where it stands, so nothing moves away under a hand that reaches for it. */
export class Suggestions {
  #kept: readonly string[] = [];

  forget(): void {
    this.#kept = [];
  }

  /** `ranked` is off where a person chose an order of their own. */
  split(
    candidates: readonly Candidate[],
    ranked: boolean,
  ): { suggested: Candidate[]; tracking: Candidate[] } {
    const suggested = candidates.filter(({ status }) => status === "ready");
    if (ranked) suggested.sort((a, b) => compare(a, b).order);
    const others = new Map(
      candidates
        .filter(({ status }) => status !== "ready")
        .map((entry) => [entry.row.workId, entry]),
    );
    const present = new Set(candidates.map(({ row }) => row.workId));
    const places = this.#kept.filter((workId) => present.has(workId));
    for (const [index, workId] of places.entries()) {
      const stopped = others.get(workId);
      if (!stopped) continue;
      suggested.splice(index, 0, stopped);
      others.delete(workId);
    }
    this.#kept = suggested.map(({ row }) => row.workId);
    return { suggested, tracking: [...others.values()] };
  }
}

/** The other pull requests that are ready now: those a merge of `pick` makes
 * the Hub check again, because they go into the same branch, and the rest. */
export function othersReady(pick: ViewerRowUpdate, rows: Rows, now: number) {
  const recheck: ViewerRowUpdate[] = [];
  const elsewhere: ViewerRowUpdate[] = [];
  for (const row of rows.values()) {
    if (row.workId === pick.workId || mergeStatus(row, now) !== "ready")
      continue;
    const same =
      row.repoId === pick.repoId &&
      row.mergeTarget?.baseRef === pick.mergeTarget?.baseRef;
    (same ? recheck : elsewhere).push(row);
  }
  return { recheck, elsewhere };
}
