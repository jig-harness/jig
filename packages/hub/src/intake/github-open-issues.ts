// Scope: the governed GitHub open-issue listing used to find new and changed work.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import {
  baseAt,
  issuePolicyRef,
  locateHoldLabels,
  visibleRepository,
} from "./github-base.ts";
import { epicSummary } from "./github-epic-work.ts";
import {
  type KeepPriorities,
  prioritiesRef,
} from "./github-priorities-record.ts";
import {
  failedListedPriority,
  issuePriority,
  listedIssue,
  priorityPolicyError,
} from "./github-priority.ts";
import { OPEN_ISSUES_QUERY } from "./github-queries.ts";
import type {
  GithubRepository,
  ListedIssues,
  ManagedBase,
} from "./github-reader-types.ts";
import { answerErrors, nextCursor, nodesOf } from "./graphql.ts";
import { type PageReader, type ReadOutcome, unread } from "./read.ts";

interface OpenIssueRead {
  readonly pages: PageReader;
  readonly repository: GithubRepository;
  readonly keepPriorities: KeepPriorities;
  readonly rememberHoldLabels: (
    labels: readonly string[] | null,
    observedAtMs: number,
  ) => void;
}

export async function listOpenIssues(
  { pages, repository, rememberHoldLabels, keepPriorities }: OpenIssueRead,
  cursor: string | null,
  onBase?: (base: ManagedBase) => void,
): Promise<ReadOutcome<ListedIssues>> {
  const answer = await pages.page({
    operation: "JigOpenIssues",
    query: OPEN_ISSUES_QUERY,
    variables: {
      owner: repository.owner,
      name: repository.name,
      cursor,
      policy: issuePolicyRef(repository),
      priorities: prioritiesRef(repository.baseBranch),
      ref: `refs/heads/${repository.baseBranch ?? "HEAD"}`,
    },
  });
  if (!answer.ok) return answer;
  const enclosing = visibleRepository(answer.value, repository);
  if (!enclosing) return unread("not-visible");
  const errors = keepPriorities(enclosing, answerErrors(answer.value), pages);
  const holdLabels = locateHoldLabels(enclosing, errors);
  const observedAtMs = pages.startedAtMs;
  const base = baseAt(enclosing, repository.baseBranch);
  const withHolds =
    holdLabels !== undefined
      ? { holdLabels, holdLabelsObservedAtMs: observedAtMs }
      : {};
  if (holdLabels !== undefined) rememberHoldLabels(holdLabels, observedAtMs);
  if (base.ok) onBase?.({ ...base.value, ...withHolds });
  const nodes = nodesOf(enclosing.issues);
  const next = nextCursor(enclosing.issues);
  const failed = new Set(errors.map(failedListedPriority));
  const rank = issuePriority(
    errors.some(priorityPolicyError) ? null : enclosing.priorityPolicy,
  );
  const issues = nodes?.flatMap((node, index) => {
    const summary = epicSummary(object(node)?.subIssuesSummary)?.key;
    return listedIssue(node, rank, failed.has(index)).map((issue) =>
      summary === undefined ? issue : { ...issue, epicSummary: summary },
    );
  });
  // A missing issue can look closed, but a missing priority leaves it visible.
  return issues &&
    issues.length === nodes?.length &&
    next !== undefined &&
    errors.every(
      (error) =>
        priorityPolicyError(error) || failedListedPriority(error) !== undefined,
    )
    ? ok({ issues, next, ...withHolds })
    : unread("incomplete-read");
}
