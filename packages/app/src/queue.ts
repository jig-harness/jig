// Scope: which issues wait in the queue, what each waits for, and the orders a
// person can read them in. Nothing here says when a host takes one.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveState } from "./live-viewer.ts";
import { hostedIssue, openDependencies } from "./personal-write.ts";

export const queueOrders = [
  "Priority",
  "Recently updated",
  "Oldest update",
] as const;
export type QueueOrder = (typeof queueOrders)[number];

export const queueFacets = ["All", "Unclaimed", "Dependency"] as const;
export type QueueFacet = (typeof queueFacets)[number];

export interface QueueItem {
  readonly row: ViewerRowUpdate;
  /** The issues it still waits for, or undefined when nobody tells. */
  readonly needs: readonly string[] | undefined;
}

export interface QueueQuery {
  readonly text: string;
  readonly repo: string;
  readonly order: QueueOrder;
}

/** GitHub has no state for this. Its queue is what carries the pickup label and
 * has not begun; an attempt that ended or opened a pull request has. */
function queuedOnGitHub(row: ViewerRowUpdate, label: string | undefined) {
  return (
    label !== undefined &&
    !!row.issueLabels?.includes(label) &&
    ["waiting", "queued", "blocked", "stopped"].includes(row.state) &&
    !row.linkedPulls?.some(({ state }) => state === "open") &&
    !row.blockerKinds?.includes("human-decision")
  );
}

/** The issues that wait in their tracker's queue. */
export function queueItems(state: LiveState): QueueItem[] {
  const label = state.authority?.githubPickupLabel;
  return [...(state.view?.rows.values() ?? [])]
    .filter(
      (row) =>
        row.issueKey !== undefined &&
        row.prNumber === undefined &&
        (hostedIssue(row)
          ? queuedOnGitHub(row, label)
          : row.workflowState === "queued"),
    )
    .map((row) => ({
      row,
      needs: row.blockedBy && openDependencies(row, state),
    }));
}

/** Whether open GitHub issues are left out because no pickup label is known. */
export function labelUnknown({ authority, view }: LiveState): boolean {
  return (
    authority?.githubPickupLabel === undefined &&
    [...(view?.rows.values() ?? [])].some(hostedIssue)
  );
}

export const inFacet: Record<QueueFacet, (item: QueueItem) => boolean> = {
  All: () => true,
  // A host that the viewer may not see is left out, which is not nobody.
  Unclaimed: ({ row }) => row.hostId === null,
  Dependency: ({ needs }) => !!needs?.length,
};

/** Unset and unknown come last, as nobody ranked them. */
const rank = ({ priority }: ViewerRowUpdate) => priority || 5;
const byKey = (a: ViewerRowUpdate, b: ViewerRowUpdate) =>
  a.repoId.localeCompare(b.repoId) ||
  (a.issueKey ?? "").localeCompare(b.issueKey ?? "", undefined, {
    numeric: true,
  });

export function queueList(
  items: readonly QueueItem[],
  { text, repo, order }: QueueQuery,
): QueueItem[] {
  const wanted = text.trim().toLowerCase();
  return items
    .filter(
      ({ row }) =>
        (!repo || row.repoId === repo) &&
        `#${row.issueKey} ${row.title ?? ""}`.toLowerCase().includes(wanted),
    )
    .sort(({ row: a }, { row: b }) =>
      order === "Priority"
        ? rank(a) - rank(b) || byKey(a, b)
        : (a.updatedAtMs - b.updatedAtMs) *
            (order === "Recently updated" ? -1 : 1) || byKey(a, b),
    );
}

/** A person's own order over what is queued now. What left is gone, and what
 * came since stands at the end. */
export function previewed(
  items: readonly QueueItem[],
  order: readonly string[],
): QueueItem[] {
  const left = new Map(items.map((item) => [item.row.workId, item]));
  const placed = order.flatMap((id) => {
    const item = left.get(id);
    left.delete(id);
    return item ? [item] : [];
  });
  return [...placed, ...left.values()];
}

export function moved(
  order: readonly string[],
  from: number,
  to: number,
): string[] {
  const next = [...order];
  const [id] = next.splice(from, 1);
  if (id !== undefined) next.splice(to, 0, id);
  return next;
}
