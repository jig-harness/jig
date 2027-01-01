// Scope: which rows a `work.list` filter keeps, and their order. It judges the
// rows as this viewer reads them, so a filter or an order can tell nobody more
// than the rows do.
import type {
  LabelFilter,
  ViewerRowUpdate,
  WorkListFilter,
  WorkListSortSpec,
} from "@jig/protocol/contract";
import { carriedLabel } from "../../../../../plugin/shared/pr-labels/projection.ts";
import type { WorkItem } from "../../storage/index.ts";
import { answerPastDamage } from "./unreadable-filter.ts";

type Row = ViewerRowUpdate;
type Filter = Required<WorkListFilter>;
/** The value of each sort term, in the terms' order. */
export type SortKey = readonly (number | string | null)[];
export type WorkOrderTerm =
  | WorkListSortSpec
  | { field: "pickupPosition"; direction: "asc" };

const DRIVE_STATES: Readonly<Record<NonNullable<Row["driveState"]>, number>> = {
  driving: 0,
  parked: 1,
  stale: 2,
  converged: 3,
  ready: 4,
  checking: 5,
  stopped: 6,
  held: 7,
};
const NUMBERED = /^(?:([^\s#]+)#|#?)([0-9]{1,8})$/;

const same = (value: string | null | undefined, sought: string) =>
  value?.toLowerCase() === sought.toLowerCase();
const contains = (value: string | undefined, sought: string) =>
  value?.toLowerCase().includes(sought.toLowerCase()) ?? false;
const isOneOf = <T>(value: T | null | undefined, wanted: readonly T[]) =>
  value != null && wanted.includes(value);

/** Labels nobody reported are not known to be there, so `none` keeps them. */
function labelled(
  labels: readonly string[] = [],
  { any, all, none }: LabelFilter,
): boolean {
  const has = (label: string) => carriedLabel(labels, label) !== undefined;
  return (
    (any?.some(has) ?? true) && (all?.every(has) ?? true) && !none?.some(has)
  );
}

/** A number is a pull request or an issue, as a forge counts them together.
 * The repository may be named in full or by its last part. */
function hasNumber(row: SearchFields, number: number, repo?: string): boolean {
  const inRepo =
    !repo ||
    same(row.repoId, repo) ||
    row.repoId.toLowerCase().endsWith(`/${repo.toLowerCase()}`);
  return inRepo && (row.prNumber === number || row.issueKey === String(number));
}

type SearchFields = Pick<
  Row,
  "repoId" | "issueKey" | "title" | "prNumber" | "epicId"
>;

function matchesQuery(row: SearchFields, wanted: string): boolean {
  const text = wanted.trim();
  const [, repo, number] = NUMBERED.exec(text) ?? [];
  return number
    ? hasNumber(row, Number(number), repo)
    : contains(row.title, text) || contains(row.issueKey, text);
}

const hasKey = (key: string | undefined, wanted: readonly string[]) =>
  wanted.some((value) => same(key, value));

/** Keep rows that might match through links until their viewer projection exists. */
export function searchFilter(
  { query, titleContains, issueKeys, epicIds }: WorkListFilter,
  linkedTitles = false,
) {
  if (
    query === undefined &&
    titleContains === undefined &&
    !issueKeys &&
    !epicIds
  )
    return undefined;
  return (row: SearchFields, mayHaveLinkedIssues: boolean) =>
    (query === undefined ||
      (linkedTitles && mayHaveLinkedIssues) ||
      matchesQuery(row, query)) &&
    (titleContains === undefined ||
      (linkedTitles && mayHaveLinkedIssues) ||
      contains(row.title, titleContains)) &&
    (!issueKeys || mayHaveLinkedIssues || hasKey(row.issueKey, issueKeys)) &&
    (!epicIds ||
      mayHaveLinkedIssues ||
      hasKey(row.epicId ?? undefined, epicIds));
}

/** Every field of the contract's filter has its rule here, or this does not
 * compile. */
const RULES: {
  readonly [Field in keyof Filter]: (
    row: Row,
    wanted: Filter[Field],
    work: WorkItem,
  ) => boolean;
} = {
  group: (_row, wanted, { group }) => (group ?? "active") === wanted,
  workScope: () => true,
  repoIds: ({ repoId }, wanted) => wanted.includes(repoId),
  // A row names its host only to whoever may see it.
  hostIds: ({ hostId }, wanted) => isOneOf(hostId, wanted),
  // Storage reads only the items of that machine's ended attempts.
  endedOn: () => true,
  // Nor does it tell anybody else whether that host is still at work.
  unclaimedOnly: ({ hostId }, wanted, { attempt }) =>
    !wanted ||
    hostId === null ||
    (hostId !== undefined && attempt?.terminal !== null),
  issueKeys: ({ issueKey, linkedIssues = [] }, wanted) =>
    hasKey(issueKey, wanted) ||
    linkedIssues.some((issue) => hasKey(issue.issueKey, wanted)),
  pullRefs: (row, wanted) =>
    wanted.some(({ repoId, prNumber }) =>
      [row, ...(row.linkedPulls ?? [])].some(
        (pull) =>
          pull.prNumber === prNumber &&
          (repoId === undefined || same(pull.repoId, repoId)),
      ),
    ),
  epicIds: ({ epicId, linkedIssues = [] }, wanted) =>
    hasKey(epicId ?? undefined, wanted) ||
    linkedIssues.some((issue) => hasKey(issue.epicId ?? undefined, wanted)),
  workflowStates: ({ workflowState }, wanted) => isOneOf(workflowState, wanted),
  driveStates: ({ driveState }, wanted) => isOneOf(driveState, wanted),
  blockerKinds: ({ blockerKinds = [] }, wanted) =>
    blockerKinds.some((kind) => wanted.includes(kind)),
  mergeReadiness: ({ mergeReadiness }, wanted) =>
    isOneOf(mergeReadiness, wanted),
  // It widens what is read, and takes nothing away.
  includeRecentlyDone: () => true,
  assignees: ({ assignee }, wanted, { item }) =>
    isOneOf(assignee, wanted) ||
    item.assignees.some((login) => wanted.includes(login)),
  // Left out means unknown, and only null that nobody is assigned.
  unassigned: ({ assignee }, wanted) => !wanted || assignee === null,
  authors: ({ author }, wanted) => isOneOf(author, wanted),
  requestedReviewers: ({ requestedReviewers = [] }, wanted) =>
    requestedReviewers.some((reviewer) => wanted.includes(reviewer)),
  isDraft: ({ isDraft = false }, wanted) => isDraft === wanted,
  issueLabels: ({ issueLabels }, wanted) => labelled(issueLabels, wanted),
  pullLabels: ({ pullLabels }, wanted) => labelled(pullLabels, wanted),
  titleContains: ({ title }, wanted) => contains(title, wanted),
  query: matchesQuery,
  updatedAfterMs: ({ updatedAtMs }, wanted) => updatedAtMs >= wanted,
  updatedBeforeMs: ({ updatedAtMs }, wanted) => updatedAtMs <= wanted,
  closedAfterMs: ({ closedAtMs }, wanted) =>
    closedAtMs != null && closedAtMs >= wanted,
};

/** Whether a row answers every field of the filter. */
export function matches(
  filter: WorkListFilter,
  row: Row,
  work: WorkItem,
  linkedTitles = false,
): boolean {
  const passes = <Field extends keyof Filter>(field: Field) => {
    const wanted = filter[field] as Filter[Field] | undefined;
    if (wanted === undefined) return true;
    const answer = answerPastDamage(field, wanted, work);
    if (answer !== undefined) return answer;
    if (RULES[field](row, wanted, work)) return true;
    if (!linkedTitles || typeof wanted !== "string") return false;
    const issues = row.linkedIssues ?? [];
    if (field === "titleContains")
      return issues.some(({ title }) => contains(title, wanted));
    return (
      field === "query" &&
      issues.some((issue) =>
        matchesQuery({ ...issue, repoId: row.repoId }, wanted),
      )
    );
  };
  return (Object.keys(RULES) as (keyof Filter)[]).every(passes);
}

/** The order asked for, or the newest change first. The work ID settles ties,
 * so a page starts exactly where the one before it ended. */
export function orderOf(
  sort: readonly WorkListSortSpec[] = [
    { field: "updatedAtMs", direction: "desc" },
  ],
): readonly WorkListSortSpec[] {
  return sort.some(({ field }) => field === "workId")
    ? sort
    : [...sort, { field: "workId", direction: "asc" }];
}

export const sortKey = (
  row: Partial<
    Record<Exclude<WorkOrderTerm["field"], "driveState">, SortKey[number]>
  > &
    Pick<Partial<Row>, "driveState">,
  order: readonly WorkOrderTerm[],
): SortKey =>
  order.map(({ field }) =>
    field === "driveState"
      ? row.driveState === undefined
        ? null
        : DRIVE_STATES[row.driveState]
      : (row[field] ?? null),
  );

/** What a row does not say comes last, in either direction. */
export function compareKeys(
  a: SortKey,
  b: SortKey,
  order: readonly WorkOrderTerm[],
): number {
  for (const [index, { direction }] of order.entries()) {
    const left = a[index] ?? null;
    const right = b[index] ?? null;
    if (left === right) continue;
    if (left === null) return 1;
    if (right === null) return -1;
    return left < right === (direction === "asc") ? -1 : 1;
  }
  return 0;
}
