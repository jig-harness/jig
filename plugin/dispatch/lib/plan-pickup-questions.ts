/**
 * The needs an item's latest ended pickup raises: the question it stopped
 * on, notified once per launch record, and the need that asks whether to
 * pick it up again when it ended with none. A batch's question belongs on
 * the member it names, or on the anchor when it names none.
 */
import { pickupNotice } from "./notices.ts";
import {
  reportEvidence,
  reportFramed,
  reportQuestion,
} from "./report-needs.ts";
import {
  endedHow,
  pickupClaimed,
  type PickupHold,
} from "./actions/pickup-hold.ts";
import { endedQuestion } from "./pickup-host-fault.ts";
import { namedMembers } from "./batch-question.ts";
import { unwrittenResult } from "./session-startup.ts";
import type { ReadRecord } from "./launches.ts";
import type { PickupInput } from "./plan-pickups.ts";
import { recoverablePickupFailure } from "./steward-recovery-failure.ts";
import type { Action, ClaimedItem, WantedItem } from "./types.ts";
import {
  ambiguousClaimReason,
  refusalOf,
  unnotedClaimReason,
} from "../../shared/pickup-refusal.ts";
import { inPrOpen, readLaunchPr } from "./stalled-pr.ts";
import { readCarriage } from "./carried-pr.ts";
import { parseMs } from "../../shared/time.ts";

/**
 * The need an item raises when its latest pickup ended without a question
 * and no rule starts it again: notified once per launch record, framed with
 * the step a person may take (release the record, or leave it).
 */
export function endedNeed(
  slug: string,
  item: Pick<WantedItem, "key" | "title" | "state">,
  latest: ReadRecord,
  why: string,
): Action {
  const { record } = latest;
  const reason = `the pickup ended without moving it on, and no rule starts it again: ${why}`;
  return {
    stage: "notify",
    target: item.key,
    record: "runtime",
    reason,
    evidence: {
      record: record.id,
      stage: "pickup",
      title: item.title,
      state: item.state,
      account: record.account,
      ended: endedHow(latest),
      ...reportEvidence(latest.report),
    },
    cause: "pickup-ended",
    notice: pickupNotice(
      slug,
      `${item.key} pickup ended, record ${record.id}`,
      `${item.key} (${item.title}): ${reason}; a person picks it up again or leaves it`,
    ),
    ...(record.workspace === null ? {} : { workspace: record.workspace.path }),
    // The pass's ended row in the outcome log already holds how it ended.
    launched: true,
  };
}

/** Recognize an older pickup whose claim landed before the launch could record it. */
export function unrecordedClaimNeed(
  item: ClaimedItem,
  input: PickupInput,
  pickup: PickupHold,
): Action | null {
  if (
    (pickup.kind !== "refused" && pickup.kind !== "ended") ||
    item.soleServedIdentity === undefined ||
    item.updatedAt === undefined ||
    input.prOpen?.prs == null ||
    inPrOpen(item, input.prOpen)
  )
    return null;
  const latest = pickup.record;
  const { record } = latest;
  const served =
    record.batchItems?.find((member) => member.key === item.key)?.person ??
    record.servedPerson;
  const refusal = claimRefusal(latest, item);

  if (
    record.repo !== input.slug ||
    served?.toLowerCase() !== item.soleServedIdentity.toLowerCase() ||
    pickupClaimed(record, item.key) ||
    refusal === null
  )
    return null;
  const pr = readLaunchPr(item, input.launches, input.sessions, input.prOpen);
  if (
    pr.read.kind !== "none" ||
    readCarriage(item, input.prOpen.carried).kind !== "none"
  )
    return null;
  if (refusal === "ambiguous") return ambiguousClaimNeed(item, input, latest);
  const why =
    "its tracker claim landed but the pickup did not record it; Release returns the item to the pickup queue";
  const need = endedNeed(input.slug, item, latest, why);
  need.evidence.unrecordedClaim = why;
  need.evidence.unrecordedClaimAt = item.updatedAt;
  return need;
}

/** Ask a person to settle a claim request whose response was lost. */
function ambiguousClaimNeed(
  item: ClaimedItem,
  input: PickupInput,
  latest: ReadRecord,
): Action {
  const { record } = latest;
  const question = `A claim request for ${item.key} may have landed, but the dispatcher could not record its result. Should the claim be verified before this item is released or picked up again?`;
  return {
    stage: "notify",
    target: item.key,
    record: "runtime",
    reason: question,
    evidence: {
      record: record.id,
      stage: "pickup",
      title: item.title,
      state: item.state,
      account: record.account,
      question,
      ...(item.updatedAt === undefined
        ? {}
        : { unrecordedClaimAt: item.updatedAt }),
      ...reportEvidence(latest.report),
    },
    cause: "pickup-question",
    notice: pickupNotice(
      input.slug,
      `${item.key} ambiguous claim, record ${record.id}`,
      `${item.key} (${item.title}): ${question}`,
    ),
    ...(record.workspace === null ? {} : { workspace: record.workspace.path }),
    launched: true,
  };
}

/** Match a refusal that proves a claim landed, or one whose result is ambiguous. */
function claimRefusal(
  latest: ReadRecord,
  item: ClaimedItem,
): "confirmed" | "ambiguous" | null {
  const unnotedClaim = unnotedClaimReason(latest.record.id, item.key);
  const ambiguousClaim = ambiguousClaimReason(latest.record.id, item.key);
  if (latest.refusal != null)
    return storedClaimRefusal(
      latest.refusal,
      item.updatedAt,
      item.key,
      unnotedClaim,
      ambiguousClaim,
    );
  return reportedClaimRefusal(latest, item, unnotedClaim);
}

/** Read the claimed or ambiguous outcome from a refusal the launch preserved. */
function storedClaimRefusal(
  refusal: NonNullable<ReadRecord["refusal"]>,
  updatedAt: string | undefined,
  key: string,
  unnotedClaim: string,
  ambiguousClaim: string,
): "confirmed" | "ambiguous" | null {
  const member = refusalOf(refusal, key);
  if (member === null || updatedAt !== member.updatedAt) return null;
  if (member.reason.startsWith(unnotedClaim)) return "confirmed";
  return member.reason.startsWith(ambiguousClaim) ? "ambiguous" : null;
}

/** Read the confirmed outcome from an older closing report. */
function reportedClaimRefusal(
  latest: ReadRecord,
  item: ClaimedItem,
  unnotedClaim: string,
): "confirmed" | null {
  const report = latest.report;
  if (
    latest.result !== "failed" ||
    report?.report.cause !== "refused" ||
    item.updatedAt === undefined
  )
    return null;
  const concluded = report.report.concluded.toLowerCase();
  const namesItem = report.report.evidence?.includes(`item:${item.key}`);
  const describesRefusal =
    concluded.includes(unnotedClaim.toLowerCase()) && namesItem === true;
  const updated = parseMs(item.updatedAt);
  return describesRefusal &&
    updated >= parseMs(latest.record.createdAt) &&
    updated <= parseMs(report.at)
    ? "confirmed"
    : null;
}

/** A claimed pickup eligible for a steward proposal once ordinary recovery has stopped. */
export function recoverableClaimNeed(
  slug: string,
  item: ClaimedItem,
  latest: ReadRecord | undefined,
  note: string | null,
): Action | null {
  if (
    latest === undefined ||
    latest.record.repo !== slug ||
    !pickupClaimed(latest.record, item.key) ||
    !recoverablePickupFailure(latest)
  )
    return null;
  const need = endedNeed(
    slug,
    item,
    latest,
    note ??
      "the pickup stopped on an account startup or transient tool failure",
  );
  if (item.updatedAt !== undefined)
    need.evidence.claimUpdatedAt = item.updatedAt;
  return need;
}

/**
 * Whether a batch question belongs elsewhere. With no named member, its
 * anchor carries the batch's question. The anchor stays fixed after release
 * so an answered question cannot reappear on a sibling.
 */
export function batchQuestionForSibling(
  latest: ReadRecord,
  item: string,
): boolean {
  const named = namedMembers(latest);
  if (named === null) return false;
  return named.length > 0 ? !named.includes(item) : latest.record.item !== item;
}

/**
 * The question a pickup's latest record asks. Where the host could not write
 * the result, one the pass managed to frame or report is kept, and otherwise
 * a person is asked to settle or release the item.
 */
function resultQuestion(
  latest: ReadRecord,
  key: string,
  unwritten: boolean,
  hasDecision: boolean,
): string | null {
  if (!unwritten) return endedQuestion(latest);
  if (!hasDecision)
    return `Should ${key} be settled or released, whose pickup ended without a result this host could write?`;
  return (
    latest.report?.report.question ??
    latest.framed?.decision.call.question ??
    endedQuestion(latest)
  );
}

/**
 * The need an item's latest pickup raises when its pass ended on a
 * question without recording `done`: the question, notified once per
 * launch record; `null` otherwise. A pass whose result or exit the host
 * could not write (`unwritten-result.ts`) asks nothing of its own: it is a
 * host fault (`hostFaultStop`), and only where the relaunch rule does not
 * take it (`dispatch.stalled_relaunch: never`, a batch's or an interactive
 * pickup) is a person asked to settle or release the item once the host's
 * health check passes.
 */
export function questionAsked(
  input: Pick<PickupInput, "slug" | "rerunsHeld">,
  item: { key: string; title: string; state: string },
  latest: ReadRecord,
  /** The anchor cannot show a whole-batch question, so this sibling carries it. */
  forSibling = false,
): Action | null {
  const { slug } = input;
  const unwritten = unwrittenResult(latest);
  if (unwritten && (input.rerunsHeld ?? null) !== null) return null;
  const hasDecision =
    latest.framed !== undefined || latest.report?.report.decision !== undefined;
  // Without a decision the pass framed, an unwritten result gets the generic prompt.
  const generic = unwritten && !hasDecision;
  const asked = resultQuestion(latest, item.key, unwritten, hasDecision);
  if (
    asked === null ||
    (!generic && !forSibling && batchQuestionForSibling(latest, item.key))
  )
    return null;
  const report = generic ? null : latest.report;
  const question = reportQuestion(report, asked);
  const framed = generic ? undefined : reportFramed(latest.framed, report);
  const { record } = latest;
  const reason = generic
    ? `the pickup ended without a result: this host could not write it (since ${latest.unwritten}), and its health check passes again, but the relaunch rule did not take it: ${question}`
    : `the pickup stopped on a question for a person: ${question}`;
  return {
    stage: "notify",
    target: item.key,
    record: "runtime",
    reason,
    evidence: {
      record: record.id,
      stage: "pickup",
      title: item.title,
      state: item.state,
      account: record.account,
      question,
      ...reportEvidence(report),
    },
    cause: "pickup-question",
    ...(framed === undefined ? {} : { framed }),
    notice: pickupNotice(
      slug,
      `${item.key} question, record ${record.id}`,
      `${item.key} (${item.title}): ${reason}; nothing starts for it until the item leaves the dispatch states and comes back`,
    ),
    ...(record.workspace === null ? {} : { workspace: record.workspace.path }),
    // The pass's ended row in the outcome log already holds how it ended.
    launched: true,
  };
}
