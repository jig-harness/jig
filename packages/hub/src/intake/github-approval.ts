// Scope: the approval history of one pull request, as GitHub's timeline states
// it: submitted reviews, dismissals and review requests. The effective
// decision is the forge's own answer and is never counted from these events.
import type { ForgeObservation } from "@jig/protocol/contract";
import { object } from "../server/wire.ts";
import { named } from "./graphql.ts";
import { commitSha, instantMs, type Json, stableId } from "./values.ts";

type ApprovalEvidence = NonNullable<ForgeObservation["approvalEvidence"]>;
type ApprovalEvent = ApprovalEvidence["events"][number];
type ReviewEvent = Extract<ApprovalEvent, { readonly reviewId: string }>;
type ActorKind = ReviewEvent["actorKind"];

/** The most events one observation carries. */
const MAX_EVENTS = 64;

const DECISION = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  REVIEW_REQUIRED: "review-required",
} as const;

const REVIEW = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  COMMENTED: "commented",
} as const;

const ACTOR_KIND: Readonly<Record<string, ActorKind>> = {
  User: "human",
  Bot: "bot",
};

/** An account by its immutable ID. A team has none here, and a deleted
 * account is null, so neither can be named. */
function account(value: unknown): { id: string; kind: ActorKind } | undefined {
  const actor = object(value);
  const id = stableId(actor?.databaseId);
  return id === undefined
    ? undefined
    : { id, kind: named(ACTOR_KIND, actor?.__typename) ?? "unknown" };
}

/** What the timeline has shown so far, which later entries refer to. */
interface History {
  /** How each dismissed review read before its dismissal. */
  readonly dismissed: ReadonlyMap<string, unknown>;
  /** The latest request to each reviewer, and whether it still stands. */
  readonly requests: Map<string, { id: string; open: boolean }>;
}

function occurrence(entry: Json, time: unknown) {
  const eventId = stableId(entry.id);
  const occurredAtMs = instantMs(time);
  return eventId === undefined || occurredAtMs === undefined
    ? undefined
    : { eventId, revision: 1, occurredAtMs };
}

function reviewOf(value: unknown) {
  const review = object(value);
  const reviewId = stableId(review?.fullDatabaseId);
  const reviewer = account(review?.author);
  return reviewId === undefined || reviewer === undefined
    ? undefined
    : {
        reviewId,
        reviewer,
        reviewedHeadSha: commitSha(object(review?.commit)?.oid) ?? null,
      };
}

function submitted(entry: Json, history: History): ReviewEvent | undefined {
  const at = occurrence(entry, entry.submittedAt);
  const review = reviewOf(entry);
  if (!at || !review) return undefined;
  const { reviewId, reviewer, reviewedHeadSha } = review;
  // A dismissal replaces the review's state, and only its own event still
  // says what the review had said.
  const state =
    entry.state === "DISMISSED" ? history.dismissed.get(reviewId) : entry.state;
  const action = named(REVIEW, state);
  if (action === undefined) return undefined;
  return {
    ...at,
    reviewerId: reviewer.id,
    reviewerKind: reviewer.kind,
    actorId: reviewer.id,
    actorKind: reviewer.kind,
    reviewId,
    action,
    reviewedHeadSha,
  };
}

function dismissal(entry: Json): ReviewEvent | undefined {
  const at = occurrence(entry, entry.createdAt);
  const review = reviewOf(entry.review);
  const actor = account(entry.actor);
  if (!at || !review || !actor) return undefined;
  return {
    ...at,
    reviewerId: review.reviewer.id,
    reviewerKind: review.reviewer.kind,
    actorId: actor.id,
    actorKind: actor.kind,
    reviewId: review.reviewId,
    action: "dismissed",
    reviewedHeadSha: review.reviewedHeadSha,
  };
}

/** Who was asked by whom, and when. */
function parties(entry: Json) {
  const at = occurrence(entry, entry.createdAt);
  const reviewer = account(entry.requestedReviewer);
  const actor = account(entry.actor);
  return at && reviewer && actor
    ? {
        ...at,
        reviewerId: reviewer.id,
        reviewerKind: reviewer.kind,
        actorId: actor.id,
        actorKind: actor.kind,
        requestedHeadSha: null,
      }
    : undefined;
}

function requested(
  entry: Json,
  { requests }: History,
): ApprovalEvent | undefined {
  const event = parties(entry);
  if (!event) return undefined;
  const { eventId: requestId, reviewerId } = event;
  const action = requests.has(reviewerId) ? "rerequested" : "requested";
  requests.set(reviewerId, { id: requestId, open: true });
  return { ...event, requestId, action };
}

/** A removal names the request it ends. Without that request it is a gap. */
function requestRemoved(
  entry: Json,
  { requests }: History,
): ApprovalEvent | undefined {
  const event = parties(entry);
  if (!event) return undefined;
  const ended = requests.get(event.reviewerId);
  if (!ended?.open) return undefined;
  requests.set(event.reviewerId, { id: ended.id, open: false });
  return { ...event, requestId: ended.id, action: "request-removed" };
}

function approvalEvent(
  entry: Json,
  history: History,
): ApprovalEvent | undefined {
  switch (entry.__typename) {
    case "PullRequestReview":
      return submitted(entry, history);
    case "ReviewDismissedEvent":
      return dismissal(entry);
    case "ReviewRequestedEvent":
      return requested(entry, history);
    case "ReviewRequestRemovedEvent":
      return requestRemoved(entry, history);
    default:
      return undefined;
  }
}

/** A review its author has not submitted is no occurrence yet. */
const isDraftReview = (entry: Json | undefined) =>
  entry?.__typename === "PullRequestReview" && entry.state === "PENDING";

function dismissedStates(timeline: readonly unknown[]) {
  const states = new Map<string, unknown>();
  for (const value of timeline) {
    const entry = object(value);
    const reviewId = stableId(object(entry?.review)?.fullDatabaseId);
    if (entry?.__typename === "ReviewDismissedEvent" && reviewId !== undefined)
      states.set(reviewId, entry.previousReviewState);
  }
  return states;
}

/** GitHub's own decision. Null is its answer that no review is needed. */
function forgeDecision(value: unknown): ApprovalEvidence["forgeDecision"] {
  return value === null ? "none" : (named(DECISION, value) ?? "unavailable");
}

/**
 * The evidence for one comparison. `timeline` is the whole history the source
 * returned; an occurrence that cannot be attributed or dated is left out and
 * makes the coverage partial, as does a history longer than one observation.
 */
export function approvalEvidence(
  pull: Json,
  baseRef: string,
  timeline: readonly unknown[],
): ApprovalEvidence {
  const history: History = {
    dismissed: dismissedStates(timeline),
    requests: new Map(),
  };
  const events: ApprovalEvent[] = [];
  let complete = true;
  for (const value of timeline) {
    const entry = object(value);
    if (isDraftReview(entry)) continue;
    const event = entry && approvalEvent(entry, history);
    if (event) events.push(event);
    else complete = false;
  }
  return {
    baseRef,
    forgeDecision: forgeDecision(pull.reviewDecision),
    coverage: complete && events.length <= MAX_EVENTS ? "complete" : "partial",
    events: events.slice(-MAX_EVENTS),
  };
}
