// Which rows a `work.list` request keeps, and in which order.
import type {
  LabelFilter,
  ViewerRowUpdate,
  WorkListFilter,
  WorkListSortSpec,
} from "@jig/protocol/contract";
import { groupOf } from "./rows.ts";
import { type Item, type Team, viewer } from "./team.ts";

export interface Entry {
  readonly item: Item;
  readonly row: ViewerRowUpdate;
}
type Filter = Required<WorkListFilter>;

const contains = (text: string | undefined, wanted: string) =>
  text?.toLowerCase().includes(wanted.trim().toLowerCase()) ?? false;

const labelled = (labels: readonly string[] = [], wanted: LabelFilter) =>
  (wanted.any?.some((label) => labels.includes(label)) ?? true) &&
  (wanted.all?.every((label) => labels.includes(label)) ?? true) &&
  !wanted.none?.some((label) => labels.includes(label));

const oneOf = <T>(value: T | null | undefined, wanted: readonly T[]) =>
  value != null && wanted.includes(value);

const forViewer = (item: Item): boolean => {
  if (item.kind === "issue")
    return item.assignee === undefined || item.assignee === viewer;
  return (
    item.author === viewer ||
    (item.issue !== undefined && forViewer(item.issue))
  );
};

/** Every field of the contract's filter has its rule here, or this does not
 * compile. */
const rules = (
  team: Team,
): {
  readonly [Field in keyof Filter]: (
    entry: Entry,
    wanted: Filter[Field],
  ) => boolean;
} => ({
  group: ({ item }, wanted) => groupOf(item, team) === wanted,
  workScope: ({ item }, wanted) => wanted === "everyone" || forViewer(item),
  repoIds: ({ row }, wanted) => wanted.includes(row.repoId),
  hostIds: ({ row }, wanted) => oneOf(row.hostId, wanted),
  // The demo keeps no history of ended attempts.
  endedOn: () => false,
  unclaimedOnly: ({ row }, wanted) => !wanted || row.state !== "running",
  issueKeys: ({ row }, wanted) =>
    oneOf(row.issueKey, wanted) ||
    !!row.linkedIssues?.some(({ issueKey }) => wanted.includes(issueKey)),
  pullRefs: ({ row }, wanted) =>
    wanted.some(
      ({ repoId, prNumber }) =>
        [row, ...(row.linkedPulls ?? [])].some(
          (pull) => pull.prNumber === prNumber,
        ) &&
        (repoId === undefined || row.repoId === repoId),
    ),
  epicIds: ({ row }, wanted) => oneOf(row.epicId, wanted),
  workflowStates: ({ row }, wanted) => oneOf(row.workflowState, wanted),
  driveStates: ({ row }, wanted) => oneOf(row.driveState, wanted),
  blockerKinds: ({ row }, wanted) =>
    !!row.blockerKinds?.some((kind) => wanted.includes(kind)),
  mergeReadiness: ({ row }, wanted) => oneOf(row.mergeReadiness, wanted),
  includeRecentlyDone: () => true,
  assignees: ({ row }, wanted) => oneOf(row.assignee, wanted),
  unassigned: ({ row }, wanted) => !wanted || row.assignee === null,
  authors: ({ row }, wanted) => oneOf(row.author, wanted),
  requestedReviewers: ({ row }, wanted) =>
    !!row.requestedReviewers?.some((name) => wanted.includes(name)),
  isDraft: ({ row }, wanted) => (row.isDraft ?? false) === wanted,
  issueLabels: ({ row }, wanted) => labelled(row.issueLabels, wanted),
  pullLabels: ({ row }, wanted) => labelled(row.pullLabels, wanted),
  titleContains: ({ row }, wanted) => contains(row.title, wanted),
  query: ({ row }, wanted) => {
    const number = /^(?:\S*#)?(\d{1,8})$/.exec(wanted.trim())?.[1];
    return number
      ? row.issueKey === number || String(row.prNumber) === number
      : contains(row.title, wanted);
  },
  updatedAfterMs: ({ row }, wanted) => row.updatedAtMs >= wanted,
  updatedBeforeMs: ({ row }, wanted) => row.updatedAtMs <= wanted,
  closedAfterMs: ({ row }, wanted) => (row.closedAtMs ?? 0) >= wanted,
});

export function keep(
  entries: readonly Entry[],
  filter: WorkListFilter,
  team: Team,
): Entry[] {
  const all = rules(team);
  const passes = <Field extends keyof Filter>(entry: Entry, field: Field) => {
    const wanted = filter[field] as Filter[Field] | undefined;
    return wanted === undefined || all[field](entry, wanted);
  };
  const fields = Object.keys(all) as (keyof Filter)[];
  return entries.filter((entry) =>
    fields.every((field) => passes(entry, field)),
  );
}

const sortValue = (row: ViewerRowUpdate, field: WorkListSortSpec["field"]) =>
  field === "driveState" ? null : (row[field] ?? null);

type Value = ReturnType<typeof sortValue>;
/** What a row does not say comes last in either direction. */
const compare = (left: Value, right: Value, upward: 1 | -1): number => {
  if (left === right) return 0;
  if (left === null || right === null) return left === null ? 1 : -1;
  return left < right ? -upward : upward;
};

/** In the order asked for, or the newest change first. */
export function sorted(
  entries: readonly Entry[],
  sort: readonly WorkListSortSpec[] = [
    { field: "updatedAtMs", direction: "desc" },
  ],
): ViewerRowUpdate[] {
  const order: readonly WorkListSortSpec[] = [
    ...sort,
    { field: "workId", direction: "asc" },
  ];
  return entries
    .map(({ row }) => row)
    .sort((a, b) => {
      for (const { field, direction } of order) {
        const found = compare(
          sortValue(a, field),
          sortValue(b, field),
          direction === "asc" ? 1 : -1,
        );
        if (found) return found;
      }
      return 0;
    });
}
