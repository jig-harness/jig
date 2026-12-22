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
import { repoPartition, trackerPartition } from "../storage/records.ts";
import {
  CLOSED_BY_REFERENCES,
  CLOSING_REFERENCES,
  type LinkAssertion,
  type TrustedRead,
} from "../storage/source-model.ts";
import { approvalEvidence } from "./github-approval.ts";
import { reviewThreadsOf } from "./github-review-threads.ts";
import { members, named, wholeList } from "./graphql.ts";
import type { TargetAnswer } from "./read.ts";
import { issueTarget, pullTarget } from "./targets.ts";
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
  /** The issues it closes. */
  readonly closing: readonly unknown[];
  readonly threads: readonly unknown[];
  readonly timeline: readonly unknown[];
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

/** The issues a pull closes, of the references its pages showed. One that
 * cannot be named makes them incomplete, and they retract nothing then. */
export function closingLinks(
  closing: readonly unknown[],
  { forgeId, repositoryId }: Pick<GithubContext, "forgeId" | "repositoryId">,
): { links: readonly LinkAssertion[]; complete: boolean } {
  const partition = trackerPartition(forgeId);
  const peers = closing.flatMap((node) => {
    const peer = issueIdentity(object(node) ?? {});
    return peer
      ? [{ partition, item: issueTarget(peer.namespace, peer.itemId) }]
      : [];
  });
  const complete = peers.length === closing.length;
  if (!complete && peers.length === 0) return { links: [], complete };
  return {
    links: [
      {
        producer: forgeId,
        scope: repositoryId,
        factFamily: CLOSING_REFERENCES,
        relation: "closes",
        peers,
      },
    ],
    complete,
  };
}

/** The open pulls that say they close this issue, as the issue itself lists
 * them. Undefined when the list is not whole: an open pull may then be hidden,
 * and nothing tells which one. A closed issue needs none. */
function closerLinks(
  issue: Json,
  { forgeId, repositoryId }: GithubContext,
): readonly LinkAssertion[] | undefined {
  if (issue.state === "CLOSED") return [];
  const closers = wholeList(
    members(
      issue.closedByPullRequestsReferences,
      (pull) => {
        const repository = stableId(object(pull.repository)?.databaseId);
        const number = itemNumber(pull.number);
        const state = named(PULL_STATE, pull.state);
        return repository && number && state
          ? {
              state,
              peer: {
                partition: repoPartition(forgeId, repository),
                item: pullTarget(number),
              },
            }
          : undefined;
      },
      MAX_MEMBERS,
    ),
  );
  return (
    closers && [
      {
        producer: forgeId,
        scope: repositoryId,
        factFamily: CLOSED_BY_REFERENCES,
        relation: "links",
        peers: closers
          .filter(({ state }) => state === "open")
          .map(({ peer }) => peer),
        whole: true,
      },
    ]
  );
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

export function pullFacts(
  pages: PullPages,
  context: GithubContext,
): Found | undefined {
  const { pull, closing: references, threads, timeline } = pages;
  const labels = members(pull.labels, labelName, MAX_MEMBERS);
  const reviewers = members(pull.reviewRequests, reviewerName, MAX_MEMBERS);
  const closing = closingLinks(references, context);
  const baseRef = text(pull.baseRefName, 255);
  const sourceUpdatedAtMs = instantMs(pull.updatedAt);
  const observation = {
    sourceInstanceId: context.forgeId,
    repo: context.repo,
    prNumber: pull.number,
    observedAtMs: context.observedAtMs,
    headSha: commitSha(pull.headRefOid),
    baseSha: commitSha(pull.baseRefOid),
    mergeableState: named(MERGEABLE, pull.mergeStateStatus) ?? "unknown",
    unresolvedThreadCount: unresolvedThreads(threads),
    ...stated("pullLabels", wholeList(labels)),
    ...stated("requestedReviewers", wholeList(reviewers)),
    ...stated("state", named(PULL_STATE, pull.state)),
    ...stated("title", text(pull.title, 256)),
    ...stated("url", text(pull.url, 512)),
    ...stated("author", text(object(pull.author)?.login, 128)),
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
    reviewThreads: reviewThreadsOf(
      pages,
      object(pull.reviewThreads)?.totalCount,
    ),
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

/** The parent inside the same repository. One elsewhere needs a namespace the
 * contract has no place for. */
function parentOf(issue: Json, context: GithubContext) {
  if (issue.parent === null) return { parentIssueId: null, complete: true };
  const parent = issueIdentity(object(issue.parent) ?? {});
  return parent?.namespace === context.repositoryId
    ? { parentIssueId: parent.itemId, complete: true }
    : { complete: false };
}

/** The labels of an issue, if the answer holds them all. */
export const issueLabels = (issue: Json) =>
  wholeList(members(issue.labels, labelName, MAX_MEMBERS));

/** The facts of an issue. Without the whole list of what closes it there are
 * none: the issue waits, and no other one does. */
export function issueFacts(
  issue: Json,
  context: GithubContext,
  priority?: number | null,
): Found | "incomplete-read" | undefined {
  const { forgeId, repositoryId, observedAtMs } = context;
  const labels = members(issue.labels, labelName, MAX_MEMBERS);
  const blockers = members(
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
  const { complete: assigned, ...assignee } = soleAssignee(issue);
  const { complete: placed, ...parent } = parentOf(issue, context);
  const links = closerLinks(issue, context);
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
  if (!links) return "incomplete-read";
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
    links,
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
