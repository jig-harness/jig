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

/** A pull request rarely has a priority of its own, so it takes that of the
 * issue it answers. */
function priorityOf(row: ViewerRowUpdate, rows: Rows) {
  if (row.priority != null) return row.priority;
  const issues = new Set(row.linkedIssues?.map(({ issueKey }) => issueKey));
  if (row.issueKey !== undefined) issues.add(row.issueKey);
  if (!issues.size) return row.priority;
  for (const { repoId, prNumber, issueKey, priority } of rows.values())
    if (
      prNumber === undefined &&
      priority != null &&
      repoId === row.repoId &&
      issueKey !== undefined &&
      issues.has(issueKey)
    )
      return priority;
  return row.priority;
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
  priority === undefined ? 6 : priority || 5;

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
  readonly #kept = new Set<string>();

  forget(): void {
    this.#kept.clear();
  }

  /** `ranked` is off where a person chose an order of their own. */
  split(
    candidates: readonly Candidate[],
    ranked: boolean,
  ): { suggested: Candidate[]; tracking: Candidate[] } {
    for (const { row, status } of candidates)
      if (status === "ready") this.#kept.add(row.workId);
    const suggested = candidates.filter(({ row }) =>
      this.#kept.has(row.workId),
    );
    return {
      suggested: ranked
        ? suggested.sort((a, b) => compare(a, b).order)
        : suggested,
      tracking: candidates.filter(({ row }) => !this.#kept.has(row.workId)),
    };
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
