import type {
  ViewerRowUpdate,
  WorkListFilter,
  WorkListReply,
  WorkListSortSpec,
} from "@jig/protocol/contract";
import type { ListQuery } from "./facets.ts";
import { type MergeStatus, mergeStatus } from "./merge-evidence.ts";
import { driveStates } from "./query.ts";
import { type CommittedView, rowChangesSince } from "./viewer-state.ts";

import { feedAfter, type Positioned } from "./open-view.ts";

type Page = Positioned<WorkListReply["payload"]>;
type Row = ViewerRowUpdate;

export type PageRowsOptions = {
  includes: (repoId: string) => boolean;
  merging: boolean;
  useRoster: boolean;
  keepsClosed: boolean;
  limit: number | undefined;
};

function rowOnPage(
  result: ViewerRowUpdate,
  current: ViewerRowUpdate | undefined,
  options: PageRowsOptions,
  now: number,
): { row: ViewerRowUpdate; status: MergeStatus } | undefined {
  const recentlyClosed =
    result.closedAtMs != null ||
    ["closed", "merged"].includes(result.state) ||
    ["done", "cancelled"].includes(result.workflowState ?? "");
  // The scoped page decides membership. A closed result outside the
  // roster stays hidden until the query asks for recently done work.
  if (!current && recentlyClosed && !options.keepsClosed) return undefined;
  const row = options.useRoster ? (current ?? result) : result;
  const status = mergeStatus(row, now);
  if (options.merging && status === undefined) return undefined;
  return { row, status };
}

/** What can be displayed from the scoped page or its initial feed fallback. */
export function pageRows(
  results: Iterable<ViewerRowUpdate>,
  roster: ReadonlyMap<string, ViewerRowUpdate>,
  options: PageRowsOptions,
  now: number,
): { row: ViewerRowUpdate; status: MergeStatus }[] {
  const rows: { row: ViewerRowUpdate; status: MergeStatus }[] = [];
  for (const result of results) {
    if (!options.includes(result.repoId)) continue;
    const listed = rowOnPage(result, roster.get(result.workId), options, now);
    if (!listed) continue;
    rows.push(listed);
    if (options.limit !== undefined && rows.length >= options.limit) break;
  }
  return rows;
}

/** Which visible facts can change the Hub's answer to an active filter.
 * Unclaimed work also depends on the Hub's attempt record. */
const inputs: Record<keyof WorkListFilter, readonly (keyof Row)[] | null> = {
  workScope: ["assigneeId", "assignee", "author", "assignees"],
  group: [
    "state",
    "reason",
    "attempt",
    "workflowState",
    "trackerState",
    "linkedPulls",
    "blockerKinds",
    "closedAtMs",
  ],
  repoIds: ["repoId"],
  hostIds: ["hostId"],
  unclaimedOnly: null,
  // The day's window slides, so any change may move an item in or out.
  endedOn: null,
  issueKeys: ["issueKey", "linkedIssues"],
  pullRefs: ["repoId", "prNumber", "linkedPulls"],
  epicIds: ["epicId", "linkedIssues"],
  workflowStates: ["workflowState"],
  driveStates: ["driveState"],
  blockerKinds: ["blockerKinds"],
  mergeReadiness: ["mergeReadiness"],
  includeRecentlyDone: null,
  assignees: ["assignee", "assignees"],
  unassigned: ["assignee"],
  authors: ["author"],
  requestedReviewers: ["requestedReviewers"],
  isDraft: ["isDraft"],
  issueLabels: ["issueLabels"],
  pullLabels: ["pullLabels"],
  titleContains: ["title", "linkedIssues"],
  query: ["repoId", "title", "issueKey", "prNumber", "linkedIssues"],
  updatedAfterMs: ["updatedAtMs"],
  updatedBeforeMs: ["updatedAtMs"],
  closedAfterMs: ["closedAtMs"],
};

export function sameWorkFilter(
  filter: WorkListFilter,
  before: Row,
  after: Row,
): boolean {
  return (Object.keys(filter) as (keyof WorkListFilter)[]).every((key) => {
    const value = filter[key];
    const fields = inputs[key];
    if (value === undefined) return true;
    if (fields === null) return value === false;
    return fields.every(
      (field) => JSON.stringify(before[field]) === JSON.stringify(after[field]),
    );
  });
}

/** Compare with the last row in the Hub's order. Missing values come last.
 * A drive-state order whose values differ goes back to the Hub. */
function beforeBoundary(
  row: Row,
  boundary: Row,
  sort: readonly WorkListSortSpec[],
): boolean | undefined {
  for (const { field, direction } of sort) {
    const a = row[field] ?? null;
    const b = boundary[field] ?? null;
    if (a === b) continue;
    if (a === null) return false;
    if (b === null) return true;
    if (field === "driveState") return undefined;
    return direction === "asc" ? a < b : a > b;
  }
  return false;
}

function remainsOnPage(
  before: Row,
  after: Row,
  sort: readonly WorkListSortSpec[],
  firstPage: boolean,
  boundary: Row | undefined,
): boolean {
  if (sort.every(({ field }) => before[field] === after[field])) return true;
  // A later page has an opaque lower bound, and moving the last item of a
  // page would leave its Next cursor pointing at the old key.
  if (!firstPage || boundary?.workId === before.workId) return false;
  return !boundary || beforeBoundary(after, boundary, sort) === true;
}

function couldChangeMembership(
  items: readonly Row[],
  before: CommittedView | undefined,
  after: CommittedView | undefined,
): boolean {
  if (before) return true;
  const ids = new Set(items.map(({ workId }) => workId));
  const rows = after?.rows ?? new Map<string, Row>();
  return (
    [...rows.keys()].some((id) => !ids.has(id)) ||
    [...ids].some((id) => !rows.has(id))
  );
}

function reconcileOverlap(
  page: Page,
  query: ListQuery,
  before: CommittedView | undefined,
  after: CommittedView | undefined,
  alreadyRead: boolean,
): { page: Page; refresh: boolean } {
  const items = page.items.flatMap((item) => {
    const row = after?.rows.get(item.workId);
    if (!row) return before?.rows.has(item.workId) ? [] : [item];
    if (!page.readPosition) return [item];
    return sameWorkFilter(query.filter, item, row) ? [row] : [];
  });
  const refresh =
    items.length !== page.items.length ||
    !page.readPosition ||
    (!alreadyRead && couldChangeMembership(items, before, after));
  return { page: { ...page, items }, refresh };
}

export function applyWorkPageChanges(
  page: Page,
  query: ListQuery,
  before: CommittedView | undefined,
  after: CommittedView | undefined,
  firstPage: boolean,
  boundary: Row | undefined,
): { page: Page; refresh: boolean } {
  if (page.readPosition && !feedAfter(page.readPosition, after))
    return { page, refresh: false };
  // A catch-up batch can contain changes the page has already read. At the
  // same storage position only facts that change with time can move the page.
  const alreadyRead =
    !!page.readPosition &&
    page.readPosition.serial === after?.readPosition?.serial;
  const change =
    alreadyRead && before?.readPosition?.serial !== after?.readPosition?.serial
      ? undefined
      : rowChangesSince(before, after);
  if (!change) return reconcileOverlap(page, query, before, after, alreadyRead);
  return applyWorkPageDelta(
    page,
    query,
    before,
    after,
    change,
    firstPage,
    boundary,
  );
}

function applyWorkPageDelta(
  page: Page,
  query: ListQuery,
  before: CommittedView | undefined,
  after: CommittedView | undefined,
  change: NonNullable<ReturnType<typeof rowChangesSince>>,
  firstPage: boolean,
  boundary: Row | undefined,
): { page: Page; refresh: boolean } {
  const visible = new Set(page.items.map(({ workId }) => workId));
  let refresh =
    change.removed.size > 0 ||
    (query.filter.group === "queue" && change.updated.size > 0);
  const items = page.items.flatMap((item) => {
    if (change.removed.has(item.workId)) return [];
    if (!change.updated.has(item.workId)) return [item];
    const row = after?.rows.get(item.workId);
    if (
      !row ||
      row.evidenceRevision < item.evidenceRevision ||
      !sameWorkFilter(query.filter, item, row)
    ) {
      // Membership needs a fresh scoped list. Clear the old entry meanwhile.
      refresh = true;
      return [];
    }
    refresh ||= !remainsOnPage(item, row, query.sort, firstPage, boundary);
    return [row];
  });
  for (const id of change.updated) {
    if (visible.has(id)) continue;
    const old = before?.rows.get(id);
    const row = after?.rows.get(id);
    if (!old || !row || !sameWorkFilter(query.filter, old, row)) {
      refresh = true;
    } else if (query.sort.some(({ field }) => old[field] !== row[field])) {
      refresh ||=
        !firstPage ||
        !boundary ||
        beforeBoundary(row, boundary, query.sort) !== false;
    }
  }
  return { page: { ...page, items }, refresh };
}

/** Keep the order the reader already sees and put new results after survivors. */
export function keepWorkOrder(page: Page, order: readonly string[]): Page {
  const items = new Map(page.items.map((row) => [row.workId, row]));
  const known = order.flatMap((id) => {
    const row = items.get(id);
    items.delete(id);
    return row ? [row] : [];
  });
  return { ...page, items: [...known, ...items.values()] };
}

function sortValue(
  row: Row,
  field: WorkListSortSpec["field"],
): string | number | null {
  if (field === "driveState") {
    return row.driveState === undefined
      ? null
      : driveStates.indexOf(row.driveState);
  }
  return row[field] ?? null;
}

/** Work uses the Hub's ordering of visible fields, including nulls last. */
function compareWorkRows(
  a: Row,
  b: Row,
  sort: readonly WorkListSortSpec[],
): number {
  for (const { field, direction } of sort) {
    const left = sortValue(a, field);
    const right = sortValue(b, field);
    if (left === right) continue;
    if (left === null) return 1;
    if (right === null) return -1;
    return left < right === (direction === "asc") ? -1 : 1;
  }
  return 0;
}

export function workOrderDiffers(
  items: readonly Row[],
  sort: readonly WorkListSortSpec[],
): boolean {
  return items.some((row, i) => {
    const prior = items[i - 1];
    return prior !== undefined && compareWorkRows(prior, row, sort) > 0;
  });
}

export function sortWorkPage(
  page: Page,
  sort: readonly WorkListSortSpec[],
): Page {
  return {
    ...page,
    items: page.items.toSorted((a, b) => compareWorkRows(a, b, sort)),
  };
}
