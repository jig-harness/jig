// Scope: the governed GitHub open-issue listing used to find new and changed work.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import {
  baseAt,
  issuePolicyBlob,
  issuePolicyRef,
  locateHoldLabels,
  visibleRepository,
} from "./github-base.ts";
import {
  epicSummary,
  epicWorkKey,
  issueTypeName,
  listedEpicType,
} from "./github-epic-work.ts";
import {
  type KeepPriorities,
  prioritiesRef,
} from "./github-priorities-record.ts";
import {
  failedListingField,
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
  readonly forgeId: string;
  readonly pages: PageReader;
  readonly repository: GithubRepository;
  readonly keepPriorities: KeepPriorities;
  readonly rememberHoldLabels: (
    labels: readonly string[] | null,
    observedAtMs: number,
  ) => void;
}

export async function listOpenIssues(
  {
    forgeId,
    pages,
    repository,
    rememberHoldLabels,
    keepPriorities,
  }: OpenIssueRead,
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
  const fields = errors
    .filter((error) => !priorityPolicyError(error))
    .map(failedListingField);
  if (!fields.every((field) => field !== undefined))
    return unread("incomplete-read");
  const failed = Map.groupBy(fields, ({ index }) => index);
  const rank = issuePriority(
    errors.some(priorityPolicyError) ? null : enclosing.priorityPolicy,
  );
  const policy = issuePolicyBlob(enclosing, errors);
  const issues = nodes?.flatMap((node, index) => {
    const summary = epicSummary(object(node)?.subIssuesSummary);
    const listed = object(node) ?? {};
    const issueType = issueTypeName(listed);
    const epicType = listedEpicType(listed, policy);
    return listedIssue(
      node,
      rank,
      failed.get(index)?.map(({ field }) => field),
      { forgeId, repositoryId: repository.repositoryId },
    ).map((issue) => ({
      ...issue,
      ...(summary === undefined
        ? {}
        : { epicSummary: epicWorkKey(summary, policy) }),
      ...(issueType === undefined ? {} : { issueType }),
      ...(epicType ? { epicType } : {}),
    }));
  });
  // An unreadable issue can look closed. An unreadable field leaves it visible.
  return issues && issues.length === nodes?.length && next !== undefined
    ? ok({ issues, next, ...withHolds })
    : unread("incomplete-read");
}
