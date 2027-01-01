// Scope: which filters of `work.list` an item with a damaged record passes. One on
// a fact that can be read applies as it does to every item. What can't be read
// may fit, so the item stays in sight, except where the filter asks for what is
// done, free or ready to merge: it never counts as one of those.
import type { WorkListFilter } from "@jig/protocol/contract";
import type { WorkItem } from "../../storage/index.ts";

type Filter = Required<WorkListFilter>;
type Lost = NonNullable<WorkItem["lost"]>;
type Answer = boolean | undefined;

const has = (lost: Lost, ...facts: readonly Parameters<Lost["has"]>[0][]) =>
  facts.some((fact) => lost.has(fact));
const asksOnlyFor = <T>(wanted: readonly T[], ...claims: readonly T[]) =>
  wanted.every((value) => claims.includes(value));

/** What each filter says without the fact it asks about, or undefined where its
 * own rule can answer. A field that stands not here reads known facts only, or
 * storage has already applied it to the item. */
const ANSWERS: {
  readonly [Field in keyof Filter]?: (
    wanted: Filter[Field],
    lost: Lost,
    work: WorkItem,
  ) => Answer;
} = {
  // Of its runs and its merge nothing is known.
  hostIds: () => true,
  blockerKinds: () => true,
  unclaimedOnly: (wanted) => !wanted,
  driveStates: (wanted) => !asksOnlyFor(wanted, "ready", "converged"),
  mergeReadiness: (wanted) => !asksOnlyFor(wanted, "ready"),
  // Storage has looked for the text and the keys, also where they are lost. An
  // item that got here has them, or may have them by a link.
  query: () => true,
  titleContains: () => true,
  issueKeys: () => true,
  epicIds: () => true,
  // An issue may be linked to such a pull request, and its links aren't read.
  pullRefs: (_wanted, lost, { item }) =>
    item.kind === "issue" || has(lost, "pr_number") || undefined,
  workflowStates: (wanted, lost) =>
    has(lost, "workflow")
      ? !asksOnlyFor(wanted, "done", "cancelled")
      : undefined,
  assignees: (_wanted, lost) =>
    has(lost, "assignee", "facets", "presence") || undefined,
  authors: (_wanted, lost) => has(lost, "author") || undefined,
  isDraft: (_wanted, lost) => has(lost, "draft") || undefined,
  requestedReviewers: (_wanted, lost) =>
    has(lost, "facets", "presence") || undefined,
  issueLabels: (_wanted, lost, { item }) =>
    (item.kind === "issue" && has(lost, "facets", "presence")) || undefined,
  pullLabels: (_wanted, lost, { item }) =>
    (item.kind === "pull" && has(lost, "facets", "presence")) || undefined,
};

/** The answer for an item with a damaged record, or undefined where the rule of
 * the filter applies as it does to every item. */
export function answerPastDamage<Field extends keyof Filter>(
  field: Field,
  wanted: Filter[Field],
  work: WorkItem,
): Answer {
  return work.unreadable
    ? ANSWERS[field]?.(wanted, work.lost ?? new Set(), work)
    : undefined;
}
