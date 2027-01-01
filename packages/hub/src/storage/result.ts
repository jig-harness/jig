import {
  publicationPreviewBytes,
  publicationRefusalCode,
} from "@jig/protocol/publication-preview";
import {
  leadingWrites,
  RESULT_SUMMARY_LIMIT,
} from "@jig/protocol/followup-writes";
import { matchesRoundPreview } from "./publication-round.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { ParkedDecision } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { stripVTControlCharacters } from "node:util";
import { recordAttemptContact } from "./attempt-contact.ts";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Queries,
  type ReviewDigest,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { roundOfAttempt } from "./drive-rounds.ts";
import { issueStop } from "./edited-issue.ts";
import { followupOfAttempt } from "./followup.ts";
import { recordSpend, type SpendCaps } from "./launch-spend.ts";
import { foldWorkResult, type WorkResult } from "./measurement/report.ts";
import { endHeldWishes, endWishesAtNewGate } from "./merge-wish-rows.ts";
import { holdForAnswer, questionRefusal, storedQuestion } from "./questions.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { publicationStarted, proposalRecord } from "./publication-record.ts";
import { canonicalJson, decidedNow } from "./records.ts";
import {
  checkReplay,
  conflict,
  grantStale,
  instanceGenerationMatches,
  type KeyedRequest,
  type ReplayIdentity,
  replayIdentity,
  saveReplay,
} from "./replay.ts";

export type { WorkResult };

export interface HostWorkResult extends KeyedRequest {
  readonly hostId: string;
  readonly authorityGeneration: number;
  readonly nowMs: number;
  readonly result: WorkResult;
  /** The hosts whose agents cannot answer their own questions. */
  readonly verifiedHosts?: readonly string[];
}

export interface WorkResultReceipt {
  readonly workId: string;
  readonly attempt: number;
  readonly resultKind: WorkResult["resultKind"];
  readonly attemptClosed: boolean;
  readonly recordedAtMs: number;
}

interface ReportedAttempt {
  readonly host_id: string;
  readonly lease_id: string;
  readonly generation: bigint;
  readonly terminal: string | null;
  readonly target: string;
  readonly evidence_rev: bigint;
  readonly proposal: string | null;
}

function replayedReceipt(value: unknown): WorkResultReceipt {
  const record = value as Partial<Record<keyof WorkResultReceipt, unknown>>;
  if (
    typeof value !== "object" ||
    value === null ||
    typeof record.workId !== "string" ||
    (record.resultKind !== "proposal" && record.resultKind !== "terminal") ||
    typeof record.attemptClosed !== "boolean"
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid result replay receipt",
    );
  return {
    workId: record.workId,
    attempt: storedInteger(record.attempt, "replayed attempt", 1),
    resultKind: record.resultKind,
    attemptClosed: record.attemptClosed,
    recordedAtMs: storedInteger(record.recordedAtMs, "replayed result time"),
  };
}

/** The failed checks a round's agent found outside the change: this report's,
 * else what an earlier report of the attempt said. */
function unrelatedChecksOf(
  result: Extract<WorkResult, { resultKind: "proposal" }>,
  previous: ReturnType<typeof proposalRecord>,
): { readonly unrelatedChecks?: readonly string[] } {
  const unrelatedChecks =
    "unrelatedChecks" in result && Array.isArray(result.unrelatedChecks)
      ? result.unrelatedChecks.slice(0, 64)
      : previous?.unrelatedChecks;
  return unrelatedChecks?.length ? { unrelatedChecks } : {};
}

function recordProposal(
  tx: Queries,
  result: Extract<WorkResult, { resultKind: "proposal" }>,
  nowMs: number,
  prior: string | null,
) {
  const preview =
    "publicationPreview" in result ? result.publicationPreview : undefined;
  const validPreview =
    preview &&
    matchesRoundPreview(tx, result, preview) &&
    preview.digest === digestBytes(publicationPreviewBytes(preview)) &&
    preview.protectedFiles.every((path) => preview.files.includes(path));
  const approvalId = "approvalId" in result ? result.approvalId : undefined;
  const previous = proposalRecord(prior);
  const asked = approvalId && previous?.approvalId === approvalId;
  if (approvalId && !asked) endWishesAtNewGate(tx, result.workId, nowMs);
  const same =
    validPreview &&
    asked &&
    previous?.publicationPreview?.digest === preview.digest;
  const proposal = canonicalJson({
    ...(same && previous?.decision ? { decision: previous.decision } : {}),
    version: 1,
    evidenceRevision: result.evidenceRevision,
    recordedAtMs: nowMs,
    ...(validPreview && approvalId ? { publicationPreview: preview } : {}),
    ...(approvalId ? { approvalId } : {}),
    ...unrelatedChecksOf(result, previous),
  });
  tx.run(sql`UPDATE attempt SET patch_digest=${result.patchDigest ?? null},proposal=${proposal}
    WHERE p='work' AND work_id=${result.workId} AND attempt_no=${result.attempt}`);
}

type TerminalResult = Extract<WorkResult, { resultKind: "terminal" }>;

/** The line that the work's page shows, and all that the agent wrote. */
interface Unasked {
  readonly questionRefusal: string;
  readonly refusedQuestion: ParkedDecision;
}

/** A question that the Hub does not put to a person ends its attempt as failed.
 * Its words stay with the attempt. */
function acceptedResult(
  tx: Queries,
  { hostId, result, verifiedHosts = [] }: HostWorkResult,
): { readonly result: WorkResult; readonly unasked?: Unasked } {
  if (!("question" in result)) return { result };
  const refusal = questionRefusal(tx, result, hostId, verifiedHosts);
  if (!refusal) return { result };
  const { question, ...rest } = result;
  return {
    result: { ...rest, outcome: "failed" },
    unasked: {
      questionRefusal: oneLine(
        `Its agent asked a person, but ${refusal}: ${question.call.question}`,
      ),
      refusedQuestion: question,
    },
  };
}

const cleanLines = (text: string) =>
  stripVTControlCharacters(text)
    .split("\n")
    .map((line) => line.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim())
    .filter(Boolean)
    .join("\n");

function summaryOfFollowup(
  tx: Queries,
  { summary, outcome, workId, attempt }: TerminalResult,
) {
  if (
    !summary ||
    outcome !== "completed" ||
    !followupOfAttempt(tx, workId, attempt)
  )
    return undefined;
  return cleanLines(summary);
}

/** The lines that arrived whole: a host may have cut the last one of a result
 * that is as long as it can be. */
const wholeLines = (summary: string) =>
  summary.length < RESULT_SUMMARY_LIMIT
    ? summary
    : summary.slice(0, Math.max(0, summary.lastIndexOf("\n")));

/** Keep what a follow-up wrote to the tracker, however its attempt ended and
 * also when the result comes after the attempt was closed: the writes stand. */
function recordFollowupWrites(
  tx: Queries,
  { workId, attempt, summary }: TerminalResult,
) {
  const writes = summary ? leadingWrites(cleanLines(wholeLines(summary))) : [];
  if (!writes.length || !followupOfAttempt(tx, workId, attempt)) return;
  const stored = first<{ proposal: string | null }>(
    tx,
    sql`SELECT proposal FROM attempt
      WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`,
  );
  const followupWrites = writes
    .map(({ what, url }) => `${what} ${url}`)
    .join("\n");
  tx.run(sql`UPDATE attempt SET proposal=${canonicalJson({ ...proposalRecord(stored?.proposal ?? null), followupWrites })}
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`);
}

/** One line of what a host says, as the work's page shows it. The cut leaves no
 * half of a character, which cannot be stored. */
const oneLine = (text: string) =>
  stripVTControlCharacters(text)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .slice(0, 512)
    .replace(/[\ud800-\udbff]$/, "");

/** How a host words an agent's refusal: its code, then its reason. The
 * publisher's own refusals begin with a sentence. */
const WORKER_REFUSAL = /^[a-z][a-z0-9-]*: /;

/** What is kept of a refusal: an agent's words, or the publisher's code. */
function refusedAs({ outcome, summary = "" }: TerminalResult): {
  readonly workerRefusal?: string;
  readonly refusal?: ReturnType<typeof publicationRefusalCode>;
} {
  if (outcome !== "refused") return {};
  return WORKER_REFUSAL.test(summary)
    ? { workerRefusal: oneLine(summary) }
    : { refusal: publicationRefusalCode(summary) };
}

/** The same with what stopped the result, where a host only learned that its
 * issue changed. The Hub knows what did. */
function namedRefusal(
  tx: Queries,
  result: TerminalResult,
  pickupLabels: readonly string[],
): ReturnType<typeof refusedAs> {
  const refused = refusedAs(result);
  if (refused.refusal !== "issue-changed") return refused;
  const stop = issueStop(tx, result.workId, result.attempt, pickupLabels);
  return stop ? { refusal: stop } : refused;
}

/** The host prefixes an agent's decline with its refusal code. */
const DECLINE =
  /^(?:stale-revision|effect-forbidden|outside-scope|dependency-unavailable): /;

/** A refusal kept on its own, shown as the row's reason, keeps no second copy:
 * a round whose comparison moved, or a question the Hub did not take. */
const keptElsewhere = (result: TerminalResult, unasked: Unasked | undefined) =>
  !!unasked ||
  ((("roundComparisonMoved" in result && !!result.roundComparisonMoved) ||
    ("roundConflictGone" in result && !!result.roundConflictGone)) &&
    !!result.summary &&
    result.workId.startsWith("pull:"));

/** A repair round keeps any reason its host gave; a follow-up keeps its own
 * summary and writes instead. */
const isRound = (tx: Queries, { workId, attempt }: TerminalResult) =>
  workId.startsWith("pull:") && !followupOfAttempt(tx, workId, attempt);

/** The reason a failed attempt gave: an agent's decline, and on a repair round
 * any reason its host gave, or that it gave none. A round that was recorded
 * before reasons were kept has neither. */
function failureReason(
  tx: Queries,
  result: TerminalResult,
  unasked: Unasked | undefined,
): { readonly attemptDecline?: string; readonly gaveNoReason?: true } {
  const { outcome, summary = "" } = result;
  if (outcome !== "failed" || keptElsewhere(result, unasked)) return {};
  const code = DECLINE.exec(summary);
  const round = isRound(tx, result);
  if (!code && !round) return {};
  const clean = oneLine(summary)
    .replace(/[\p{Zl}\p{Zp}]/gu, " ")
    .trimEnd();
  if (clean.trim().length > (code?.[0].length ?? 0))
    return { attemptDecline: clean };
  return round ? { gaveNoReason: true } : {};
}

/** The result without a claim that is not its attempt's to make: only a round
 * that resolves a conflict can find it gone. */
function ownClaims(tx: Queries, result: TerminalResult): TerminalResult {
  if (!("roundConflictGone" in result)) return result;
  const { roundConflictGone: _, ...rest } = result;
  const round = roundOfAttempt(tx, result.workId, result.attempt);
  return round?.task === "conflict.resolve" ? result : rest;
}

function roundRefusalOf(result: TerminalResult) {
  const out: Record<string, true | string> = {};
  if ("roundComparisonMoved" in result && result.roundComparisonMoved)
    out.roundComparisonMoved = true;
  if ("roundConflictGone" in result && result.roundConflictGone)
    out.roundConflictGone = true;
  if (Object.keys(out).length && result.summary)
    out.roundRefusal = oneLine(result.summary);
  return out;
}

/** Close the attempt. An effect that may still act keeps the attempt's targets
 * until it is settled, so no other attempt can act on them meanwhile. */
function closeAttempt(
  tx: Queries,
  opId: string,
  reported: TerminalResult,
  nowMs: number,
  previous: string | null,
  pickupLabels: readonly string[],
  unasked?: Unasked,
) {
  const result = ownClaims(tx, reported);
  const { workId, attempt, outcome } = result;
  const checkoutPrefix = "stale-revision: the workspace ";
  const checkoutRefusal =
    outcome === "failed" && result.summary?.startsWith(checkoutPrefix)
      ? oneLine(result.summary.slice("stale-revision: ".length))
      : undefined;
  const followupSummary = summaryOfFollowup(tx, result);
  const { refusal, ...agentRefusal } = namedRefusal(tx, result, pickupLabels);
  const details = {
    ...agentRefusal,
    ...(checkoutRefusal ? { checkoutRefusal } : {}),
    ...failureReason(tx, result, unasked),
    ...(outcome === "failed" && workId.startsWith("pull:")
      ? roundRefusalOf(result)
      : {}),
    ...(followupSummary ? { followupSummary } : {}),
    ...unasked,
    ...("question" in result
      ? { question: storedQuestion(result.question, nowMs) }
      : {}),
  };
  if (Object.keys(details).length) {
    tx.run(sql`UPDATE attempt SET proposal=${canonicalJson({ ...proposalRecord(previous), ...details })}
      WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`);
  }
  tx.run(sql`UPDATE attempt SET terminal=${outcome}
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`);
  tx.run(sql`UPDATE effect SET status='abandoned'
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt} AND status='reserved'`);
  tx.run(sql`DELETE FROM exclusive_target WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
    AND NOT EXISTS (SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND status IN ('possibly-started','running','possibly-sent','escalated'))`);
  tx.run(sql`UPDATE offer SET status='invalidated'
    WHERE p='work' AND work_id=${workId} AND status='pending'`);
  tx.run(sql`UPDATE work_order SET evaluation=evaluation+1,next_due=${nowMs}
    WHERE p='work' AND work_id=${workId}`);
  if ("question" in result) holdForAnswer(tx, opId, result, nowMs);
  // Only a person can decide what follows a refusal, and a release ends the hold.
  if (outcome === "refused") {
    tx.run(sql`INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
      VALUES ('work',${`refused:${opId}`},${workId},'hold','hub',1,
        ${canonicalJson(refusal ? { attempt, refusal } : { attempt })})`);
    endHeldWishes(tx, workId, "hold");
  }
}

function checkResult({ result }: HostWorkResult) {
  identifier(result.workId);
  identifier(result.leaseId);
  safeInteger(result.attempt, "reported attempt", 1);
  safeInteger(result.evidenceRevision, "reported evidence revision", 1);
  if (
    result.usage?.tokenBreakdown.some(
      ({ startedAtMs, endedAtMs }) => endedAtMs < startedAtMs,
    )
  )
    throw new HubStorageError("invalid-input", "a token line ends too early");
}

function priorResult(
  tx: Queries,
  generation: number,
  identity: ReplayIdentity,
) {
  if (!instanceGenerationMatches(tx, generation)) return grantStale;
  const replay = checkReplay(tx, identity, "work");
  if (replay.kind === "conflict") return conflict("key-reused");
  if (replay.kind === "prior")
    return { ...unchanged, value: replayedReceipt(replay.outcome) };
  return undefined;
}

export function resultOperations(
  mutate: RecoveryMutation,
  now: () => number,
  {
    spendCaps = new Map(),
    pickupLabels = [],
    reviewDigest,
  }: {
    readonly spendCaps?: SpendCaps | undefined;
    readonly pickupLabels?: readonly string[] | undefined;
    readonly reviewDigest?: ReviewDigest | undefined;
  },
) {
  return {
    /**
     * Record what a host reports of its attempt. The host may have restarted,
     * lost its lease or been stopped since: the report is still kept, and a
     * closed attempt stays as it was closed. Only a report on other evidence
     * than its open attempt was claimed on is refused and not kept. Recording a
     * proposal permits nothing by itself, because every effect checks the
     * lease, the evidence and the controls again.
     */
    recordWorkResult(request: HostWorkResult) {
      checkResult(request);
      const { hostId } = request;
      const { workId, attempt, leaseId, resultKind } = request.result;
      const { idempotencyKey, ...payload } = request.result;
      const identity = replayIdentity(
        hostId,
        "OP-HOST-07",
        { id: request.id, idempotencyKey },
        payload,
        safeInteger(request.nowMs, "result time"),
      );
      return mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          const { nowMs, authorityGeneration } = decidedNow(request, now);
          const prior = priorResult(tx, authorityGeneration, identity);
          if (prior) return prior;
          const stored = first<ReportedAttempt>(
            tx,
            sql`SELECT a.host_id,a.lease_id,a.generation,a.terminal,a.proposal,w.target,w.evidence_rev FROM attempt AS a
              JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
              WHERE a.p='work' AND a.work_id=${workId} AND a.attempt_no=${attempt}`,
          );
          if (!stored) return refuse("not-found");
          if (stored.host_id !== hostId) return refuse("outside-scope");
          if (stored.lease_id !== leaseId) return conflict("lease-lost");
          const open = stored.terminal === null;
          // The work gets no other evidence while its attempt is open.
          if (
            open &&
            storedInteger(stored.evidence_rev, "work evidence revision", 1) !==
              request.result.evidenceRevision
          )
            return refuse("stale-evidence");
          recordAttemptContact(tx, workId, attempt, nowMs);
          const { result, unasked } = acceptedResult(tx, request);
          foldWorkResult(tx, {
            hostId,
            target: stored.target,
            generation: storedInteger(
              stored.generation,
              "attempt.generation",
              1,
            ),
            result,
            receivedAtMs: nowMs,
            reviewDigest,
          });
          recordSpend(tx, spendCaps, result);
          if (
            open &&
            result.resultKind === "proposal" &&
            !publicationStarted(tx, workId, attempt)
          )
            recordProposal(tx, result, nowMs, stored.proposal);
          if (open && result.resultKind === "terminal")
            closeAttempt(
              tx,
              opId,
              result,
              nowMs,
              stored.proposal,
              pickupLabels,
              unasked,
            );
          if (result.resultKind === "terminal")
            recordFollowupWrites(tx, result);
          const value: WorkResultReceipt = {
            workId,
            attempt,
            resultKind,
            attemptClosed: !open || resultKind === "terminal",
            recordedAtMs: nowMs,
          };
          saveReplay(tx, identity, "work", opId, value);
          return { ...changed, value };
        },
        { retryKey: identity.key },
      );
    },
  };
}
