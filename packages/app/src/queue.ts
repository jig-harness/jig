// Scope: which issues wait in the queue, what each waits for, and the orders a
// person can read them in. Nothing here says when a host takes one.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveState } from "./live-viewer.ts";
import { issueIdentity } from "./epic-graph.ts";
import { hostedIssue } from "./personal-write.ts";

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

/** An open or draft pull request means the work has begun, in any tracker. A
 * claim may leave the tracker's own state as it was. */
const pullOpen = (row: ViewerRowUpdate) =>
  !!row.linkedPulls?.some(({ state }) => state === "open" || state === "draft");

/** GitHub has no state for this. Its queue is what the Hub has offered, with or
 * without the label, and what carries the pickup label and has not begun; an
 * attempt that ended or opened a pull request has. The Hub offers only the
 * exact pickup label, so one in another case queues nothing. */
function queuedOnGitHub(row: ViewerRowUpdate, label: string | undefined) {
  return (
    (row.state === "queued" ||
      (label !== undefined &&
        !!row.issueLabels?.includes(label) &&
        ["waiting", "blocked", "stopped"].includes(row.state))) &&
    !row.blockerKinds?.includes("human-decision")
  );
}

type ByIssue = ReadonlyMap<string, readonly ViewerRowUpdate[]>;

/** What still stands in the way, by the rule the Inbox's writes follow. The
 * feed drops a GitHub issue that closes, so there only a row that is there
 * blocks. Elsewhere only one that is done does not. */
function needsOf(row: ViewerRowUpdate, byIssue: ByIssue): string[] {
  const hosted = hostedIssue(row);
  return (row.blockedBy ?? [])
    .filter((ref) => {
      const known = byIssue.get(issueIdentity(ref)) ?? [];
      return hosted
        ? known.some(({ state }) => state !== "closed")
        : !known.some(({ workflowState }) => workflowState === "done");
    })
    .map(({ issueKey }) => issueKey);
}

/** The issues that wait in their tracker's queue. */
export function queueItems(state: LiveState): QueueItem[] {
  const label = state.authority?.githubPickupLabel;
  const rows = [...(state.view?.rows.values() ?? [])];
  // Once for all of them, as a long queue would ask again for each.
  const byIssue = new Map<string, ViewerRowUpdate[]>();
  for (const row of rows)
    if (row.issueRef) {
      const id = issueIdentity(row.issueRef);
      byIssue.set(id, [...(byIssue.get(id) ?? []), row]);
    }
  return rows
    .filter(
      (row) =>
        row.issueKey !== undefined &&
        row.prNumber === undefined &&
        !pullOpen(row) &&
        (hostedIssue(row)
          ? queuedOnGitHub(row, label)
          : row.workflowState === "queued"),
    )
    .map((row) => ({
      row,
      needs: row.blockedBy && needsOf(row, byIssue),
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
