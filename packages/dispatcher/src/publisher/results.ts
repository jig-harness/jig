// Scope: give the hub one result of an attempt (OP-HOST-07) through the host's
// one signed client. A lost answer is asked for again under the same key.
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import {
  leadingWrites,
  RESULT_SUMMARY_LIMIT,
  writeLine,
} from "@jig/protocol/followup-writes";
import {
  isWorkResultReply,
  type WorkResultProposalPayload,
  type WorkResultRequest,
} from "@jig/protocol/contract";
import {
  type HostSigner,
  type HubClient,
  randomId,
} from "@jig/protocol/hub-client";
import { renderParkedDecision } from "../../../../plugin/shared/decisions/park.ts";
import { digestOf, type Proposal, type PublicationClaim } from "./proposal.ts";
import { NO_CONFLICT } from "./git.ts";
import { comparisonMoved } from "./prepare-round.ts";
import type {
  Asked,
  Ended,
  EndedAt,
  FollowupReceipt,
  Prepared,
} from "./publications.ts";
import type { PublishRequest } from "./publish.ts";
import type { Grant } from "../host/hub.ts";
import type { Measured } from "../host/usage.ts";

/** What every report of an attempt can carry. */
export interface Reported {
  /** What the attempt used. */
  readonly measured?: Measured | undefined;
  /** Told each time the disk took a note of what the publication waits for. */
  readonly noted?: (() => void) | undefined;
}

/** What an attempt did to the pull request that its result names. A question
 * has a report of its own. */
const OUTCOMES = {
  published: "completed",
  failed: "failed",
  person: "refused",
  stopped: "aborted",
} as const satisfies Record<
  Exclude<Ended["state"], "asked">,
  WorkResultRequest["payload"]["outcome"]
>;

const endKey = ({
  workId,
  attempt,
}: Pick<PublicationClaim, "workId" | "attempt">) =>
  `end:${digestOf(workId).slice(-32)}:${attempt}`;

/** Build the terminal result that closes an attempt at the Hub. */
export function terminalResult(
  {
    claim,
    executionMeta,
    measured,
  }: Pick<PublishRequest, "claim" | "executionMeta" | "measured">,
  { end, endedAtMs }: EndedAt,
): WorkResultRequest["payload"] {
  if (end.state === "asked") return questionResult(claim, end, endedAtMs);
  return {
    idempotencyKey: endKey(claim),
    workId: claim.workId,
    attempt: claim.attempt,
    leaseId: claim.leaseId,
    resultKind: "terminal",
    outcome: OUTCOMES[end.state],
    ...(claim.round && end.state === "failed" && comparisonMoved(end.reason)
      ? { roundComparisonMoved: true as const }
      : {}),
    ...(claim.round && end.state === "failed" && end.reason === NO_CONFLICT
      ? { roundConflictGone: true as const }
      : {}),
    evidenceRevision: claim.evidenceRevision,
    ...(executionMeta ? { executionMeta } : {}),
    ...measured,
    summary: summaryOf(claim, end),
    completedAtMs: endedAtMs,
  };
}

function questionResult(
  claim: PublicationClaim,
  { state: outcome, question, executionMeta, usage, runEvidence }: Asked,
  completedAtMs: number,
): WorkResultRequest["payload"] {
  return {
    idempotencyKey: endKey(claim),
    workId: claim.workId,
    attempt: claim.attempt,
    leaseId: claim.leaseId,
    resultKind: "terminal",
    outcome,
    evidenceRevision: claim.evidenceRevision,
    question,
    ...(executionMeta ? { executionMeta } : {}),
    ...(usage ? { usage } : {}),
    ...(runEvidence ? { runEvidence } : {}),
    completedAtMs,
  };
}

/** The same end for a Hub that does not take the question: a failed attempt
 * that keeps the words. */
function unasked(
  payload: WorkResultRequest["payload"],
): WorkResultRequest["payload"][] {
  if (!("question" in payload)) return [];
  const { question, ...rest } = payload;
  const failed = {
    ...rest,
    outcome: "failed" as const,
    summary:
      `Its agent asked a person, and the Hub did not take the question.\n${renderParkedDecision(question)}`.slice(
        0,
        1_024,
      ),
  };
  return [failed, ...olderForms(failed)];
}

/** What an attempt used that was stopped before it could report. The key is
 * that of its end, so an end that was recorded stands. No other report follows,
 * so it also names what a follow-up had written by then. */
export function measuredResult(
  { workId, attempt, leaseId, evidenceRevision }: Grant,
  measured: Measured,
  written: readonly FollowupReceipt[] = [],
): WorkResultRequest["payload"] {
  const { tokenBreakdown } = measured.usage;
  return {
    idempotencyKey: endKey({ workId, attempt }),
    workId,
    attempt,
    leaseId,
    resultKind: "terminal",
    outcome: "aborted",
    evidenceRevision,
    ...measured,
    ...(written.length ? { summary: afterWrites(written, []) } : {}),
    completedAtMs: Math.max(...tokenBreakdown.map((line) => line.endedAtMs)),
  };
}

const REVIEW_ANSWERS = {
  fixed: "fixed",
  replied: "answered",
  deferred: "deferred",
  "needs-human": "person",
  rejected: "rejected",
} as const;
const THREAD_ID = /^[A-Za-z0-9._:/-]{1,128}$/;

type ReviewAnswer = (typeof REVIEW_ANSWERS)[keyof typeof REVIEW_ANSWERS];

function validReviewAnswer(
  one: unknown,
): { threadId: string; answer: ReviewAnswer } | undefined {
  if (typeof one !== "object" || one === null) return undefined;
  const { threadId, disposition } = one as Record<string, unknown>;
  if (typeof threadId !== "string" || !THREAD_ID.test(threadId))
    return undefined;
  if (
    typeof disposition !== "string" ||
    !Object.hasOwn(REVIEW_ANSWERS, disposition)
  )
    return undefined;
  return {
    threadId,
    answer: REVIEW_ANSWERS[disposition as keyof typeof REVIEW_ANSWERS],
  };
}

/** Review thread answers for a review round only: id and disposition, never text
 * or logins, one entry per thread (last wins) and capped at 200. Invalid entries
 * are skipped so a report never fails. */
function reviewAnswersOf(
  claim: PublicationClaim,
  proposal: Proposal,
): WorkResultProposalPayload["reviewAnswers"] {
  if (!claim.round || !("threadOutcomes" in proposal)) return undefined;
  if (!Array.isArray(proposal.threadOutcomes)) return undefined;
  const byThread = new Map<string, ReviewAnswer>();
  for (const one of proposal.threadOutcomes) {
    const valid = validReviewAnswer(one);
    if (!valid) continue;
    if (byThread.size >= 200 && !byThread.has(valid.threadId)) continue;
    byThread.set(valid.threadId, valid.answer);
  }
  // An empty list says that the round answered none. Entries that can't be read
  // say nothing.
  if (byThread.size === 0 && proposal.threadOutcomes.length > 0)
    return undefined;
  return [...byThread].map(([threadId, answer]) => ({ threadId, answer }));
}

/** Build the keyed result once, so every retry sends the same payload. */
export function proposalResult(
  request: Pick<
    PublishRequest,
    "claim" | "proposal" | "executionMeta" | "measured"
  >,
  prepared: Prepared,
  asked: boolean,
  dashboardApproval: boolean | undefined,
): WorkResultRequest["payload"] {
  const { claim, proposal } = request;
  const preview = dashboardApproval && asked ? prepared.preview : undefined;
  const reviewAnswers = reviewAnswersOf(claim, proposal);
  return {
    // The owner may turn the approval off while a proposal waits for it. That
    // is another report, and a key stands for one report.
    idempotencyKey: `proposal:${prepared.id}${preview ? ":dashboard" : asked ? "" : ":unasked"}`,
    workId: claim.workId,
    attempt: claim.attempt,
    leaseId: claim.leaseId,
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: claim.evidenceRevision,
    ...(prepared.patchDigest ? { patchDigest: prepared.patchDigest } : {}),
    ...(asked ? { approvalId: prepared.id } : {}),
    ...(preview ? { publicationPreview: preview } : {}),
    artifactDigests: proposal.artifacts.map(
      ({ artifactId, kind, digest, sizeBytes }) => ({
        artifactId,
        kind,
        digest,
        sizeBytes,
      }),
    ),
    usage: proposal.usage,
    ...request.measured,
    ...(request.executionMeta ? { executionMeta: request.executionMeta } : {}),
    ...(proposal.learningSignals
      ? { learningSignals: proposal.learningSignals }
      : {}),
    ...("unrelatedChecks" in proposal && proposal.unrelatedChecks
      ? { unrelatedChecks: proposal.unrelatedChecks }
      : {}),
    ...(reviewAnswers ? { reviewAnswers } : {}),
    summary: proposal.summary,
    completedAtMs: prepared.preparedAtMs,
  };
}

/** `signer` is asked for each request, because a rotation replaces the key. */
export function hubResults(client: HubClient, signer: () => HostSigner) {
  async function send(payload: WorkResultRequest["payload"]) {
    const message: WorkResultRequest = {
      kind: "work.result",
      v: 1,
      id: randomId(),
      payload,
    };
    await client.signed(
      "/v1/work/result",
      message,
      signer(),
      isWorkResultReply,
    );
  }
  const refusedAs = (error: unknown, code: string) =>
    error instanceof HubRefusal && error.code === code;

  return async (payload: WorkResultRequest["payload"]): Promise<void> => {
    const forms = [payload, ...olderForms(payload), ...unasked(payload)];
    for (const [index, form] of forms.entries())
      try {
        await send(form);
        return;
      } catch (error) {
        // The key stands for this one report, so the Hub held it already. A
        // dispatcher that was updated meanwhile may word a proposal otherwise.
        if (
          (index > 0 ||
            payload.resultKind === "proposal" ||
            payload.outcome === "asked") &&
          refusedAs(error, "key-reused")
        )
          return;
        // The Hub went back to a release that does not know a part of it. The
        // result counts more than its details.
        if (index === forms.length - 1 || !refusedAs(error, "invalid-request"))
          throw error;
      }
  };
}

/** The same report for Hubs before a part of it: without review answers,
 * without the failed checks found outside the change, without the lost caches,
 * without the newer counts, and without where the run took place. */
function olderForms(
  payload: WorkResultRequest["payload"],
): WorkResultRequest["payload"][] {
  if ("roundConflictGone" in payload && payload.roundConflictGone) {
    const { roundConflictGone: _, ...rest } = payload;
    const moved = { ...rest, roundComparisonMoved: true as const };
    return [moved, ...countsAndPlace(moved)];
  }
  return withoutReviewAnswers(payload);
}

function withoutReviewAnswers(
  payload: WorkResultRequest["payload"],
): WorkResultRequest["payload"][] {
  if (!("reviewAnswers" in payload) || payload.reviewAnswers === undefined)
    return withoutUnrelatedChecks(payload);
  const { reviewAnswers: _, ...known } = payload;
  return [known, ...withoutUnrelatedChecks(known)];
}

function withoutUnrelatedChecks(
  payload: WorkResultRequest["payload"],
): WorkResultRequest["payload"][] {
  if (!("unrelatedChecks" in payload) || payload.unrelatedChecks === undefined)
    return countsAndPlace(payload);
  const { unrelatedChecks: _, ...known } = payload;
  return [known, ...countsAndPlace(known)];
}

function countsAndPlace(
  payload: WorkResultRequest["payload"],
): WorkResultRequest["payload"][] {
  const { usage, ...rest } = payload;
  if (!usage) return withoutPlace(payload);
  const { cacheMisses, ...counted } = usage;
  const { modelCalls, turns, longCacheWriteTokens, ...known } = counted;
  const plain = { ...rest, usage: known };
  const isNew = [modelCalls, turns, longCacheWriteTokens].some(
    (count) => count !== undefined,
  );
  return [
    ...(cacheMisses === undefined ? [] : [{ ...rest, usage: counted }]),
    ...(isNew ? [plain] : []),
    ...withoutPlace(plain),
  ];
}

function withoutPlace({
  executionMeta,
  ...legacy
}: WorkResultRequest["payload"]): WorkResultRequest["payload"][] {
  return executionMeta ? [legacy] : [];
}

function didWhat({ attempt, round, followup }: PublicationClaim): string {
  if (round) return `Finished round ${attempt} of`;
  return followup
    ? "Followed up the merge of"
    : "Opened the draft pull request";
}

/** The writes first and each of them whole, then as much of the rest as fits. */
function afterWrites(
  written: readonly FollowupReceipt[],
  rest: readonly string[],
): string {
  const lines: string[] = [];
  let room = RESULT_SUMMARY_LIMIT;
  for (const write of written) {
    const line = writeLine(write);
    if (line.length >= room) continue;
    lines.push(line);
    room -= line.length + 1;
  }
  return [...lines, ...rest].join("\n").slice(0, RESULT_SUMMARY_LIMIT);
}

/** A reason never reads as one more write. */
const reasonLine = (reason: string) =>
  leadingWrites(reason).length ? `Reason: ${reason}` : reason;

/** What a person reads of the end: the writes, how it ended, and what a
 * follow-up left out. */
function summaryOf(
  claim: PublicationClaim,
  end: Exclude<Ended, Asked>,
): string {
  const { written = [] } = end;
  if (end.state !== "published")
    return afterWrites(written, [reasonLine(end.reason)]);
  const { pullRequest, undone, leftOut = [] } = end;
  return afterWrites(written, [
    `${didWhat(claim)} ${claim.repo}#${pullRequest}${undone ? `. ${undone}` : ""}`,
    ...leftOut.map((what) => `Left out: ${what.slice(0, 200)}`),
  ]);
}
