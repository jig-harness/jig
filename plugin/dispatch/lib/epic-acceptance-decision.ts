/** The shared comment history decides which pass may run and what a person owes. */
import {
  EPIC_ACCEPT_CLAIM_MARKER,
  EPIC_ACCEPT_REQUEST_MARKER,
  isVerifiedEpicWriter,
  newestEpicAcceptance,
  readEpicAcceptClaim,
  readEpicAcceptRequest,
  type EpicAcceptClaimPayload,
  type EpicAcceptRequestPayload,
  type EpicAcceptanceReading,
  type EpicVerdict,
} from "../../shared/epic-closure.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { Envelope } from "../../shared/records/envelope.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import type { CommentFact } from "../../skills/do-item/scripts/lib/tracker/port.ts";

export type EpicAcceptanceBinding = Pick<
  EpicAcceptClaimPayload,
  "childWatermark" | "epicDescHash"
>;

export type EpicAcceptanceCause =
  | "epic-acceptance-needed"
  | "epic-acceptance-ready"
  | "epic-acceptance-followups"
  | "epic-acceptance-rejected";

/** Whether a tracker need comes from the epic acceptance station. */
export function isEpicAcceptanceCause(
  cause: string | undefined,
): cause is EpicAcceptanceCause {
  return (
    cause === "epic-acceptance-needed" ||
    cause === "epic-acceptance-ready" ||
    cause === "epic-acceptance-followups" ||
    cause === "epic-acceptance-rejected"
  );
}

export interface EpicAcceptClaim {
  comment: CommentFact & { id: string };
  envelope: Envelope;
  payload: EpicAcceptClaimPayload;
  order: number;
}

interface EpicAcceptRequest {
  comment: CommentFact & { url: string };
  payload: EpicAcceptRequestPayload;
  order: number;
}

export interface EpicAcceptanceComments {
  claims: EpicAcceptClaim[];
  requests: EpicAcceptRequest[];
  verdict: EpicAcceptanceReading;
  verdictOrder: number;
  /** The scopes of the claims that count for nobody, yet show a launch was tried: another one would go the same way. */
  uncounted: EpicAcceptanceBinding[];
}

type VerifiedVerdict = Extract<EpicAcceptanceReading, { status: "valid" }>;

export type EpicAcceptanceDecision =
  | { kind: "wait" }
  | { kind: "launch"; requestUrl: string | null }
  | { kind: "need"; cause: "epic-acceptance-needed"; reason: string }
  | {
      kind: "need";
      cause: Exclude<EpicAcceptanceCause, "epic-acceptance-needed">;
      verdict: VerifiedVerdict;
    };

const VERDICT_CAUSE: Record<
  EpicVerdict,
  Exclude<EpicAcceptanceCause, "epic-acceptance-needed">
> = {
  ACCEPT: "epic-acceptance-ready",
  "ACCEPT-WITH-FOLLOWUPS": "epic-acceptance-followups",
  REJECT: "epic-acceptance-rejected",
};

/** No pass holds a lease this long, so an older claim nobody can read stops nothing. */
const UNREADABLE_CLAIM_MS = 24 * 60 * 60_000;

/** Who reads the history: its dispatcher's claim digest, and the time. */
interface HistoryReader {
  host?: string | undefined;
  nowMs?: number;
}

/** Whether the author's write permission did not read, which may pass, unlike a login known not to have it. */
const authorityUnread = (comment: CommentFact): boolean =>
  comment.ownReadBack !== true &&
  (comment.unverifiedAuthority === true ||
    comment.authorRepositoryWriter === null);

/** Whether an unread comment is recent enough to stop the epic until it reads. */
const stillBlocks = (comment: CommentFact, nowMs: number): boolean =>
  !(nowMs - parseMs(comment.createdAt) > UNREADABLE_CLAIM_MS);

function parseClaim(
  key: string,
  comment: CommentFact,
  order: number,
): Outcome<EpicAcceptClaim, "unreadable"> {
  const record = readEpicAcceptClaim(comment.body, key);
  if (!record.ok) return failed("unreadable", record.failure.reason);
  const { envelope, payload } = record.value;
  const created = parseMs(comment.createdAt);
  if (
    !comment.id ||
    !Number.isFinite(created) ||
    parseMs(payload.leaseExpiresAt) <= created ||
    (comment.editedAt != null && !Number.isFinite(parseMs(comment.editedAt))) ||
    (payload.outcome == null) !== (payload.endedAt == null) ||
    (payload.outcome == null && comment.editedAt != null) ||
    (payload.stoodDown === true && payload.outcome !== "died") ||
    envelope.writer.host !== payload.host
  )
    return failed(
      "unreadable",
      "an epic acceptance claim has inconsistent authorship, lease or settlement facts",
    );
  return ok({
    comment: { ...comment, id: comment.id },
    envelope,
    payload,
    order,
  });
}

/** A request counts only as a verified writer left it, with a link a claim can name. */
function parseRequest(
  key: string,
  comment: CommentFact,
  order: number,
  nowMs: number,
): Outcome<EpicAcceptRequest | null, "unreadable"> {
  if (!comment.body.includes(`<!-- ${EPIC_ACCEPT_REQUEST_MARKER}`))
    return ok(null);
  if (authorityUnread(comment) && stillBlocks(comment, nowMs))
    return failed(
      "unreadable",
      "the author of a request for another acceptance pass could not be verified",
    );
  if (
    !isVerifiedEpicWriter(comment) ||
    comment.editedAt != null ||
    !comment.url ||
    !Number.isFinite(parseMs(comment.createdAt))
  )
    return ok(null);
  const read = readEpicAcceptRequest(comment.body, key);
  return ok(
    read.ok
      ? {
          comment: { ...comment, url: comment.url },
          payload: read.value.payload,
          order,
        }
      : null,
  );
}

type ClaimReading =
  | { kind: "claim"; claim: EpicAcceptClaim }
  | { kind: "uncounted"; binding: EpicAcceptanceBinding }
  | null;

/** A claim comment's part in the history; `null` for one that has none. */
function readClaim(
  key: string,
  comment: CommentFact,
  order: number,
  reader: HistoryReader & { nowMs: number },
): Outcome<ClaimReading, "unreadable"> {
  if (!comment.body.includes(`<!-- ${EPIC_ACCEPT_CLAIM_MARKER}`))
    return ok(null);
  const record = readEpicAcceptClaim(comment.body, key);
  const uncounted = ok(
    record.ok
      ? { kind: "uncounted" as const, binding: record.value.payload }
      : null,
  );
  const unread = authorityUnread(comment);
  if (!unread && !isVerifiedEpicWriter(comment)) {
    // An adapter that does not say who wrote a comment leaves the host the claim names.
    const own =
      comment.ownReadBack === true ||
      (comment.self ??
        (record.ok &&
          reader.host !== undefined &&
          record.value.payload.host === reader.host));
    return own ? uncounted : ok(null);
  }
  const read = unread
    ? failed(
        "unreadable",
        "an epic acceptance claim's author could not be verified",
      )
    : parseClaim(key, comment, order);
  if (read.ok) return ok({ kind: "claim", claim: read.value });
  return stillBlocks(comment, reader.nowMs) ? read : uncounted;
}

/** The tracker promises creation order, including when two timestamps tie. */
export function readAcceptanceComments(
  key: string,
  comments: readonly CommentFact[],
  { host, nowMs = currentMs() }: HistoryReader = {},
): Outcome<EpicAcceptanceComments, "unreadable"> {
  const claims: EpicAcceptClaim[] = [];
  const requests: EpicAcceptRequest[] = [];
  const uncounted: EpicAcceptanceBinding[] = [];
  for (const [order, comment] of comments.entries()) {
    const read = readClaim(key, comment, order, { host, nowMs });
    if (!read.ok) return read;
    if (read.value?.kind === "claim") claims.push(read.value.claim);
    else if (read.value !== null) uncounted.push(read.value.binding);
    const request = parseRequest(key, comment, order, nowMs);
    if (!request.ok) return request;
    if (request.value !== null) requests.push(request.value);
  }
  const verdict = newestEpicAcceptance(comments, key);
  return ok({
    claims,
    requests,
    verdict,
    verdictOrder:
      verdict.status === "none" ? -1 : comments.indexOf(verdict.comment),
    uncounted,
  });
}

/** The claim keeps its window until settlement becomes visible or its original lease expires. */
function windowEnd(claim: EpicAcceptClaim): number {
  const expiry = parseMs(claim.payload.leaseExpiresAt);
  const end = claim.payload.endedAt;
  if (end == null) return expiry;
  const recorded = parseMs(claim.comment.editedAt ?? end);
  return Math.min(expiry, Math.max(parseMs(end), recorded));
}

/** Later contenders in the same window cannot spend anyone's request or retry. */
export function winningEpicClaims(
  claims: readonly EpicAcceptClaim[],
): EpicAcceptClaim[] {
  const winning: EpicAcceptClaim[] = [];
  const window = new Map<string, number>();
  for (const claim of claims) {
    if (claim.payload.stoodDown === true) continue;
    const watermark = claim.payload.childWatermark;
    if (parseMs(claim.comment.createdAt) < (window.get(watermark) ?? -Infinity))
      continue;
    winning.push(claim);
    window.set(watermark, windowEnd(claim));
  }
  return winning;
}

export function activeEpicClaim(
  claims: readonly EpicAcceptClaim[],
  watermark: string,
  nowMs: number,
): EpicAcceptClaim | undefined {
  return winningEpicClaims(claims).find(
    (claim) =>
      claim.payload.childWatermark === watermark &&
      claim.payload.outcome == null &&
      parseMs(claim.payload.leaseExpiresAt) > nowMs,
  );
}

export const sameEpicBinding = (
  left: EpicAcceptanceBinding,
  right: EpicAcceptanceBinding,
): boolean =>
  left.childWatermark === right.childWatermark &&
  left.epicDescHash === right.epicDescHash;

/**
 * Whether the newest verdict answers `request`. One posted while another
 * pass was running does not: that pass began before the request. A pass
 * that claimed the request answers it, and so does a verdict from after the
 * other pass's window, which is a person's own review.
 */
function answersRequest(
  { claims, verdict, verdictOrder }: EpicAcceptanceComments,
  request: EpicAcceptRequest,
): boolean {
  if (verdict.status === "none" || verdictOrder < request.order) return false;
  const winning = winningEpicClaims(claims);
  const asked = parseMs(request.comment.createdAt);
  const running = winning.findLast(
    (claim) => claim.order < request.order && windowEnd(claim) > asked,
  );
  return (
    running === undefined ||
    parseMs(verdict.comment.createdAt) > windowEnd(running) ||
    winning.some(
      (claim) =>
        claim.payload.requestUrl === request.comment.url &&
        claim.order < verdictOrder,
    )
  );
}

/** Why a person runs the review, when no further launch can supply it. */
function spentReason(
  { verdict, verdictOrder }: EpicAcceptanceComments,
  latest: EpicAcceptClaim | undefined,
): string {
  if (verdict.status === "invalid" && verdictOrder > (latest?.order ?? -1))
    return `the newest acceptance verdict does not count (${verdict.reason})`;
  return latest?.payload.outcome === "ended"
    ? "the acceptance pass ended without a current, verified verdict"
    : "two launches of the acceptance pass stopped before it finished";
}

export function acceptanceDecision(
  reading: EpicAcceptanceComments,
  binding: EpicAcceptanceBinding,
  nowMs: number,
  enabled: boolean,
): EpicAcceptanceDecision {
  if (activeEpicClaim(reading.claims, binding.childWatermark, nowMs))
    return { kind: "wait" };
  const request = reading.requests.findLast((r) =>
    sameEpicBinding(r.payload, binding),
  );
  const requestUrl = request?.comment.url ?? null;
  const attempts = winningEpicClaims(reading.claims).filter(
    (claim) =>
      sameEpicBinding(claim.payload, binding) &&
      (claim.payload.requestUrl ?? null) === requestUrl,
  );
  const latest = attempts.at(-1);
  const verdict = reading.verdict;
  if (
    verdict.status === "valid" &&
    sameEpicBinding(verdict.meta, binding) &&
    (request === undefined || answersRequest(reading, request)) &&
    (latest === undefined || reading.verdictOrder > latest.order)
  )
    return { kind: "need", cause: VERDICT_CAUSE[verdict.verdict], verdict };
  const needed = (reason: string): EpicAcceptanceDecision => ({
    kind: "need",
    cause: "epic-acceptance-needed",
    reason,
  });
  if (latest?.payload.outcome === "ended" || attempts.length >= 2)
    return needed(spentReason(reading, latest));
  if (!enabled)
    return needed("there is no current, verified acceptance verdict");
  // A claim nobody can count holds nothing, so another one would follow every tick.
  if (reading.uncounted.some((claim) => sameEpicBinding(claim, binding)))
    return needed(
      "a launch was claimed in a comment that does not count: the dispatcher's tracker login needs verified write permission, and the claim must be unchanged",
    );
  return { kind: "launch", requestUrl };
}
