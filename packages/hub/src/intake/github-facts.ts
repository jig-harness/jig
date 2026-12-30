// Scope: turn one GitHub answer into observations the contract can carry. A
// value the source did not state, or that does not fit, is left out; a list
// that is not whole makes the read partial.
import {
  type CiObservation,
  type ForgeObservation,
  isCiObservation,
  isForgeObservation,
  isTrackerObservation,
  type TrackerObservation,
} from "@jig/protocol/contract";
import { createHash } from "node:crypto";
import { object } from "../server/wire.ts";
import { trackerPartition } from "../storage/records.ts";
import type {
  ClosingPull,
  LinkAssertion,
  TrustedRead,
  TrustedReadCommit,
} from "../storage/source-model.ts";
import { approvalEvidence } from "./github-approval.ts";
import { reviewThreadsOf, shownThreadsOf } from "./github-review-threads.ts";
import { members, named, wholeList } from "./graphql.ts";
import type { TargetAnswer } from "./read.ts";
import { issueTarget } from "./targets.ts";
import {
  commitSha,
  count,
  instantMs,
  itemNumber,
  type Json,
  stableId,
  stated,
  text,
} from "./values.ts";

/** What every fact of one read shares. */
export interface GithubContext {
  readonly forgeId: string;
  readonly repositoryId: string;
  /** The repository's current `owner/name`, in lower case. */
  readonly repo: string;
  readonly observedAtMs: number;
  /** Whether the answer carried errors below the item. */
  readonly partial: boolean;
}

type Found = Extract<TargetAnswer, { readonly kind: "found" }>;
const MAX_MEMBERS = 64;
/** Observations are checked as the contract states them, with a revision. */
const anyRevision = { sourceRevision: 1 } as const;

const labelName = (label: Json) => text(label.name, 64);

function reviewerName(requested: Json): string | undefined {
  const reviewer = object(requested.requestedReviewer);
  return text(reviewer?.login ?? reviewer?.combinedSlug, 128);
}

/** An issue of this forge, by the stable repository and its number. */
function issueIdentity(issue: Json) {
  const namespace = stableId(object(issue.repository)?.databaseId);
  const number = itemNumber(issue.number);
  return namespace === undefined || number === undefined
    ? undefined
    : { namespace, itemId: String(number) };
}

function attribution(actor: unknown) {
  const externalActorId = stableId(object(actor)?.databaseId);
  return externalActorId === undefined
    ? undefined
    : ({
        sourceSystem: "github",
        externalActorId,
        principalId: null,
      } as const);
}

const MERGEABLE = {
  CLEAN: "clean",
  DIRTY: "dirty",
  BLOCKED: "blocked",
  BEHIND: "behind",
} as const;
const PULL_STATE = {
  OPEN: "open",
  CLOSED: "closed",
  MERGED: "merged",
} as const;

/** The whole history of one pull, gathered over its pages. */
export interface PullPages {
  readonly pull: Json;
  readonly threads: readonly unknown[];
  readonly timeline: readonly unknown[];
  /** The accounts that the repository names as its reviewers, in lower case.
   * Left out when its configuration was not read. */
  readonly reviewers?: readonly string[] | undefined;
}

function unresolvedThreads(threads: readonly unknown[]): number | undefined {
  let unresolved = 0;
  for (const thread of threads) {
    const resolved = object(thread)?.isResolved;
    if (typeof resolved !== "boolean") return undefined;
    if (!resolved) unresolved += 1;
  }
  return count(unresolved, 1_000);
}

/** The issues a pull closes, as far as the answer names them. A list that is
 * not whole takes none back, because its read is partial. */
function closingLinks(
  pull: Json,
  context: GithubContext,
): { links: readonly LinkAssertion[]; complete: boolean } {
  const { forgeId, repositoryId } = context;
  const partition = trackerPartition(forgeId);
  const peers = members(
    pull.closingIssuesReferences,
    (issue) => {
      const peer = issueIdentity(issue);
      return (
        peer && { partition, item: issueTarget(peer.namespace, peer.itemId) }
      );
    },
    // The pages of one read bound it. None that was seen may be left out.
    Infinity,
  );
  return {
    links: [
      {
        producer: forgeId,
        scope: repositoryId,
        factFamily: "closing-references",
        relation: "closes",
        peers: peers.values ?? [],
      },
    ],
    complete: peers.complete,
  };
}

/** The open pulls that the issue itself says close it. When the answer does not
 * hold them all, the list is null, and those it shows stand beside it. */
function closedBy(
  issue: Json,
): Pick<TrustedReadCommit, "closedBy" | "closedByShown"> {
  const { values = [], complete } = members(
    issue.closedByPullRequestsReferences,
    (pull) => {
      const repositoryId = stableId(object(pull.repository)?.databaseId);
      const number = itemNumber(pull.number);
      const state = named(PULL_STATE, pull.state);
      return repositoryId !== undefined && number !== undefined && state
        ? { state, pull: [repositoryId, number] as const }
        : undefined;
    },
    MAX_MEMBERS,
  );
  const open = values.flatMap(({ state, pull }): readonly ClosingPull[] =>
    state === "open" ? [pull] : [],
  );
  return complete
    ? { closedBy: open }
    : { closedBy: null, closedByShown: open };
}

/** The landed range and merge timestamp of a merged pull request. Left out
 * unless GitHub states the merge time, the merge commit, and its first parent.
 * GitHub GraphQL exposes only `mergeCommit.parents[0]` (exact for merge commits,
 * squash merges, and single-commit rebases; GitHub does not report merge method
 * or a separate pre-rebase base tip without extra inspection). */
function landedChange(pull: Json) {
  if (pull.state !== "MERGED") return undefined;
  const occurredAtMs = instantMs(pull.mergedAt);
  const mergeCommit = object(pull.mergeCommit);
  const afterSha = commitSha(mergeCommit?.oid);
  const parents = object(mergeCommit?.parents)?.nodes;
  const beforeSha = Array.isArray(parents)
    ? commitSha(object(parents[0])?.oid)
    : undefined;
  if (
    occurredAtMs === undefined ||
    beforeSha === undefined ||
    afterSha === undefined
  )
    return undefined;
  return {
    eventId: "merge",
    revision: 1,
    occurredAtMs,
    beforeSha,
    afterSha,
  };
}

export function mergeableStateOf(pull: Json) {
  if (pull.mergeable === "UNKNOWN") return "unknown";
  if (pull.mergeable === "CONFLICTING") return "dirty";
  return named(MERGEABLE, pull.mergeStateStatus) ?? "unknown";
}

export function pullFacts(
  pages: PullPages,
  context: GithubContext,
): Found | undefined {
  const { pull, threads, timeline } = pages;
  const labels = members(pull.labels, labelName, MAX_MEMBERS);
  const reviewers = members(pull.reviewRequests, reviewerName, MAX_MEMBERS);
  const closing = closingLinks(pull, context);
  const baseRef = text(pull.baseRefName, 255);
  const sourceUpdatedAtMs = instantMs(pull.updatedAt);
  const observation = {
    sourceInstanceId: context.forgeId,
    repo: context.repo,
    prNumber: pull.number,
    observedAtMs: context.observedAtMs,
    headSha: commitSha(pull.headRefOid),
    baseSha: commitSha(pull.baseRefOid),
    mergeableState: mergeableStateOf(pull),
    unresolvedThreadCount: unresolvedThreads(threads),
    ...stated("pullLabels", wholeList(labels)),
    ...stated("requestedReviewers", wholeList(reviewers)),
    ...stated("state", named(PULL_STATE, pull.state)),
    ...stated("title", text(pull.title, 256)),
    ...stated("url", text(pull.url, 512)),
    ...stated("author", text(object(pull.author)?.login, 128)),
    ...stated(
      "assignees",
      wholeList(
        members(
          pull.assignees,
          (person) => text(person.login, 128),
          MAX_MEMBERS,
        ),
      ),
    ),
    ...(typeof pull.isDraft === "boolean" ? { isDraft: pull.isDraft } : {}),
    ...stated(
      "commentCount",
      count(object(pull.comments)?.totalCount, 100_000),
    ),
    ...stated("additions", count(pull.additions, 10_000_000)),
    ...stated("deletions", count(pull.deletions, 10_000_000)),
    ...stated("changedFiles", count(pull.changedFiles, 100_000)),
    ...stated("actorAttribution", attribution(pull.author)),
    ...stated("landed", landedChange(pull)),
    ...(baseRef === undefined
      ? {}
      : { approvalEvidence: approvalEvidence(pull, baseRef, timeline) }),
  };
  if (sourceUpdatedAtMs === undefined || !isForge(observation))
    return undefined;
  const { repositoryId } = context;
  const reviewThreads = reviewThreadsOf(
    pages,
    object(pull.reviewThreads)?.totalCount,
  );
  const whole =
    !context.partial &&
    labels.complete &&
    reviewers.complete &&
    closing.complete &&
    baseRef !== undefined;
  return {
    kind: "found",
    sourceUpdatedAtMs,
    coverage: whole ? "complete" : "partial",
    reads: [{ kind: "forge", repositoryId, observation }],
    links: closing.links,
    ...(closing.complete ? {} : { closingUnread: true as const }),
    reviewThreads,
    ...(reviewThreads === null && {
      reviewThreadsShown: shownThreadsOf(pages),
    }),
  };
}

function isForge(
  value: object,
): value is Omit<ForgeObservation, "sourceRevision"> {
  return isForgeObservation({ ...value, ...anyRevision });
}

export function isTracker(
  value: object,
): value is Omit<TrackerObservation, "sourceRevision"> {
  return isTrackerObservation({ ...value, ...anyRevision });
}

function isCi(value: object): value is Omit<CiObservation, "sourceRevision"> {
  return isCiObservation({ ...value, ...anyRevision });
}

const ISSUE_STATE = { OPEN: "open", CLOSED: "closed" } as const;
/** A closed issue says how it ended. An open one states no workflow. */
const CLOSED_AS = {
  COMPLETED: "done",
  NOT_PLANNED: "cancelled",
  DUPLICATE: "cancelled",
} as const;

/** The one assignee the contract carries: null when there is none, nothing
 * when several people share the issue. */
function soleAssignee(issue: Json): {
  assignee?: string | null;
  complete: boolean;
} {
  const assignees = members(
    issue.assignees,
    (person) => text(person.login, 256),
    1,
  );
  if (!assignees.complete) return { complete: false };
  return { assignee: assignees.values[0] ?? null, complete: true };
}

/** Issue numbers are local to the repository that issued them. */
export function githubIssueParent(
  issue: Json,
  { forgeId, repositoryId }: Pick<GithubContext, "forgeId" | "repositoryId">,
) {
  if (issue.parent === null) return { parentIssueId: null, complete: true };
  const parent = issueIdentity(object(issue.parent) ?? {});
  if (!parent) return { complete: false };
  if (parent.namespace === repositoryId)
    return { parentIssueId: parent.itemId, complete: true };
  return {
    parentIssueRef: {
      trackerInstanceId: forgeId,
      namespace: parent.namespace,
      issueId: parent.itemId,
      issueKey: parent.itemId,
    },
    complete: true,
  };
}

/** The labels of an issue, if the answer holds them all. */
export const issueLabels = (issue: Json) =>
  wholeList(members(issue.labels, labelName, MAX_MEMBERS));

export function githubIssueBlockers(issue: Json, forgeId: string) {
  return members(
    issue.blockedBy,
    (blocker) => {
      const blocking = issueIdentity(blocker);
      return (
        blocking && {
          trackerInstanceId: forgeId,
          namespace: blocking.namespace,
          issueId: blocking.itemId,
          issueKey: blocking.itemId,
        }
      );
    },
    MAX_MEMBERS,
  );
}

export function issueFacts(
  issue: Json,
  context: GithubContext,
  priority?: number | null,
): Found | undefined {
  const { forgeId, repositoryId, observedAtMs } = context;
  const labels = members(issue.labels, labelName, MAX_MEMBERS);
  const blockers = githubIssueBlockers(issue, forgeId);
  const { complete: assigned, ...assignee } = soleAssignee(issue);
  const { complete: placed, ...parent } = githubIssueParent(issue, context);
  const number = itemNumber(issue.number);
  const sourceUpdatedAtMs = instantMs(issue.updatedAt);
  const closedAtMs = issue.closedAt === null ? null : instantMs(issue.closedAt);
  const observation = {
    sourceInstanceId: forgeId,
    namespace: repositoryId,
    itemId: String(number),
    issueKey: String(number),
    observedAtMs,
    state: named(ISSUE_STATE, issue.state),
    ...stated("priority", priority),
    ...stated("issueLabels", wholeList(labels)),
    ...stated("blockedBy", wholeList(blockers)),
    ...assignee,
    ...stated(
      "assignees",
      wholeList(
        members(
          issue.assignees,
          (person) => text(person.login, 128),
          MAX_MEMBERS,
        ),
      ),
    ),
    ...parent,
    ...stated("title", text(issue.title, 256)),
    ...stated("url", text(issue.url, 512)),
    ...stated("closedAtMs", closedAtMs),
    ...(issue.state === "CLOSED"
      ? stated("workflowState", named(CLOSED_AS, issue.stateReason))
      : {}),
    ...stated("actorAttribution", attribution(issue.author)),
  };
  if (
    number === undefined ||
    sourceUpdatedAtMs === undefined ||
    !isTracker(observation)
  )
    return undefined;
  const whole =
    !context.partial &&
    labels.complete &&
    blockers.complete &&
    assigned &&
    placed;
  return {
    kind: "found",
    sourceUpdatedAtMs,
    coverage: whole ? "complete" : "partial",
    reads: [
      {
        kind: "tracker",
        observation,
        verifiedRepositoryId: repositoryId,
      },
    ],
    links: [],
    ...closedBy(issue),
  };
}

type CheckStatus = CiObservation["status"];

const CHECK_PENDING = {
  QUEUED: "queued",
  REQUESTED: "queued",
  WAITING: "queued",
  PENDING: "queued",
  IN_PROGRESS: "running",
} as const satisfies Record<string, CheckStatus>;
/** GitHub lets a neutral or skipped required check pass. */
const CHECK_CONCLUSION = {
  SUCCESS: "passed",
  NEUTRAL: "passed",
  SKIPPED: "passed",
  FAILURE: "failed",
  TIMED_OUT: "failed",
  ACTION_REQUIRED: "failed",
  STARTUP_FAILURE: "failed",
  CANCELLED: "cancelled",
  STALE: "cancelled",
} as const satisfies Record<string, CheckStatus>;
const STATUS_STATE = {
  EXPECTED: "queued",
  PENDING: "running",
  SUCCESS: "passed",
  FAILURE: "failed",
  ERROR: "failed",
} as const satisfies Record<string, CheckStatus>;
const PROVIDER = {
  "github-actions": "github-actions",
  buildkite: "buildkite",
  "circleci-checks": "circleci",
} as const;

export function checkRun(check: Json) {
  return {
    provider:
      named(PROVIDER, object(object(check.checkSuite)?.app)?.slug) ?? "custom",
    // A rerun gets a new check run ID, so one ID has one attempt.
    runId: stableId(check.databaseId),
    checkName: check.name,
    status:
      check.status === "COMPLETED"
        ? named(CHECK_CONCLUSION, check.conclusion)
        : named(CHECK_PENDING, check.status),
    url: check.detailsUrl,
    changedAt: check.completedAt ?? check.startedAt,
  };
}

/** A status is replaced, not updated, so its context is its lasting identity. */
export function commitStatus(status: Json) {
  return {
    provider: "custom" as const,
    runId: `status-${createHash("sha256").update(String(status.context)).digest("hex").slice(0, 32)}`,
    checkName: status.context,
    status: named(STATUS_STATE, status.state),
    url: status.targetUrl,
    changedAt: status.createdAt,
  };
}

/** Every check of a commit, or undefined when one answer does not hold them
 * all. GitHub answers null for a commit that has none. */
export function checksOf(commit: Json): readonly unknown[] | undefined {
  if (commit.statusCheckRollup === null) return [];
  const contexts = members(
    object(commit.statusCheckRollup)?.contexts,
    (check) => check,
    100,
  );
  return contexts.complete ? contexts.values : undefined;
}

/**
 * The complete current check set of a commit, or undefined when the contract
 * cannot carry every check: leaving one out would state a smaller set.
 */
export function commitFacts(
  contexts: readonly unknown[],
  headSha: string,
  context: GithubContext,
): Found | undefined {
  const { forgeId, repositoryId, repo, observedAtMs } = context;
  let sourceUpdatedAtMs = 0;
  const reads: TrustedRead[] = [];
  for (const value of contexts) {
    const fields = object(value);
    if (!fields) return undefined;
    const { url, changedAt, ...check } =
      fields.__typename === "CheckRun"
        ? checkRun(fields)
        : commitStatus(fields);
    const observation = {
      sourceInstanceId: forgeId,
      repo,
      headSha,
      observedAtMs,
      runAttempt: 1,
      ...check,
      ...stated("conclusionUrl", text(url, 512)),
    };
    if (!isCi(observation)) return undefined;
    sourceUpdatedAtMs = Math.max(sourceUpdatedAtMs, instantMs(changedAt) ?? 0);
    reads.push({ kind: "ci", repositoryId, observation });
  }
  return {
    kind: "found",
    // No check carries a time, so "none" is dated by the read itself.
    sourceUpdatedAtMs: reads.length === 0 ? observedAtMs : sourceUpdatedAtMs,
    coverage: "complete",
    reads,
    links: [],
  };
}
