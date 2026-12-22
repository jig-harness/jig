/**
 * Integration helpers between `answer-summary-finding.ts`, the
 * `--check-addressed` reconciliation probe, and `drive-state.ts` for recording
 * per-fingerprint answer history and verify-then-park routing.
 */
import { helperTimeoutSeconds } from "../../../../../../plugin/shared/drive/proc.ts";
import {
  isFixDependentOutcome,
  type Outcome,
} from "../../../shared/drive/outcome.ts";
import { reviewerPosition } from "./reviewer-position.ts";
import { readDriveStateSnapshot, runDriveState } from "./state/client.ts";
import {
  decideSummaryReemission,
  type SummaryReemissionDecision,
} from "./state/summary-answer-model.ts";

export interface SummaryAnswerInput {
  fingerprint: string;
  outcome: Outcome;
  reason: string;
  verified: boolean;
}

interface ReconcileProbeMetadata {
  reviewedSha?: string;
  backlogFingerprints: Set<string>;
  winddownDeferred: Set<string>;
  bodyFingerprints: Set<string>;
}

const stringSet = (value: unknown): Set<string> =>
  Array.isArray(value) && value.every((x) => typeof x === "string")
    ? new Set(value)
    : new Set();

export function parseProbeMetadata(
  report: Record<string, unknown>,
): ReconcileProbeMetadata {
  const reviewedSha =
    typeof report.reviewedSha === "string" && report.reviewedSha !== ""
      ? report.reviewedSha
      : undefined;
  return {
    ...(reviewedSha === undefined ? {} : { reviewedSha }),
    backlogFingerprints: stringSet(report.backlogFingerprints),
    winddownDeferred: stringSet(report.winddownDeferred),
    bodyFingerprints: stringSet(report.bodyFingerprints),
  };
}

interface ParkCandidate {
  answer: SummaryAnswerInput;
  bodySourced: boolean;
  decision: Extract<SummaryReemissionDecision, { action: "park" }>;
}

interface ActionableCandidate {
  answer: SummaryAnswerInput;
  decision: Extract<SummaryReemissionDecision, { action: "actionable" }>;
}

export type PartitionAnswersResult =
  | {
      ok: true;
      toPark: ParkCandidate[];
      remaining: SummaryAnswerInput[];
      actionable: ActionableCandidate[];
      historyLost: SummaryAnswerInput[];
    }
  | {
      ok: false;
      code: number;
      stderr: string;
    };

function evaluateAnswerForParking(
  answer: SummaryAnswerInput,
  pushedSha: string,
  history: readonly { head: string; verified: boolean }[],
  meta: ReconcileProbeMetadata,
): { bodySourced: boolean; decision: SummaryReemissionDecision } {
  // A body bullet is fresh reviewer evidence and removes same-head backlog
  // grace even when the backlog also carries the same fingerprint.
  const bodySourced = meta.bodyFingerprints.has(answer.fingerprint);
  const decision = decideSummaryReemission({
    fingerprint: answer.fingerprint,
    currentHead: pushedSha,
    currentVerified: answer.verified,
    history,
    bodySourced,
    ...(meta.reviewedSha === undefined
      ? {}
      : { reviewedSha: meta.reviewedSha }),
    reviewerPosition: (sha) => reviewerPosition(sha, meta.reviewedSha),
    backlogFingerprints: meta.backlogFingerprints,
    winddownDeferred: meta.winddownDeferred,
  });
  return { bodySourced, decision };
}

type PartitionBuckets = {
  toPark: ParkCandidate[];
  remaining: SummaryAnswerInput[];
  actionable: ActionableCandidate[];
  historyLost: SummaryAnswerInput[];
};

function placeAnswer(
  buckets: PartitionBuckets,
  answer: SummaryAnswerInput,
  pushedSha: string,
  history: readonly { head: string; verified: boolean }[],
  historyWasLost: boolean,
  meta: ReconcileProbeMetadata,
): void {
  if (!isFixDependentOutcome(answer.outcome)) {
    buckets.remaining.push(answer);
    return;
  }
  const { bodySourced, decision } = evaluateAnswerForParking(
    answer,
    pushedSha,
    history,
    meta,
  );
  if (decision.action === "park") {
    buckets.toPark.push({ answer, bodySourced, decision });
  } else if (decision.action === "actionable") {
    buckets.actionable.push({ answer, decision });
  } else if (historyWasLost) {
    buckets.historyLost.push(answer);
  } else {
    buckets.remaining.push(answer);
  }
}

/**
 * Partition fix-dependent answers into those that must be parked (verified
 * across two distinct heads, or body-sourced whose verified answer cannot count
 * at its reviewed head), those that stay actionable (verification failed), those
 * blocked by truncated takeover-ledger history, and those that proceed through
 * normal posting.
 *
 * Refuses with `{ ok: false }` whenever `readDriveStateSnapshot` cannot read
 * durable history so a transient read failure never posts a duplicate answer.
 */
export async function partitionAnswersForParking(
  pr: string,
  pushedSha: string,
  answers: readonly SummaryAnswerInput[],
  meta: ReconcileProbeMetadata,
): Promise<PartitionAnswersResult> {
  const buckets: PartitionBuckets = {
    toPark: [],
    remaining: [],
    actionable: [],
    historyLost: [],
  };
  if (
    !answers.some((a) => isFixDependentOutcome(a.outcome)) ||
    pushedSha === ""
  ) {
    return { ok: true, ...buckets, remaining: [...answers] };
  }
  const snap = await readDriveStateSnapshot(pr, { stderr: "pipe" });
  if (snap === null || !snap.ok) {
    return {
      ok: false,
      code: snap?.ok === false && snap.code !== 0 ? snap.code : 1,
      stderr: snap?.ok === false ? snap.stderr : "",
    };
  }
  const summaryAnswers = snap.state.summaryAnswers;
  const historyWasLost = snap.state.summaryAnswersLost === true;
  for (const answer of answers) {
    placeAnswer(
      buckets,
      answer,
      pushedSha,
      summaryAnswers?.[answer.fingerprint] ?? [],
      historyWasLost,
      meta,
    );
  }
  return { ok: true, ...buckets };
}

/** Record each posted fix-dependent answer's head and verification status in drive state. */
export async function recordPostedFixAnswers(
  pr: string,
  pushedSha: string,
  answers: readonly SummaryAnswerInput[],
  { onlyIfMissing = false } = {},
): Promise<number> {
  for (const answer of answers) {
    if (!isFixDependentOutcome(answer.outcome)) continue;
    const res = await runDriveState(["record-summary-answer", pr], {
      stdin: JSON.stringify({
        fingerprint: answer.fingerprint,
        head: pushedSha,
        verified: answer.verified,
        ...(onlyIfMissing ? { onlyIfMissing } : {}),
      }),
      stderr: "pipe",
      timeoutSec: helperTimeoutSeconds(),
    });
    if (res.code !== 0) {
      if (res.stderr) process.stderr.write(res.stderr);
      return res.code;
    }
  }
  return 0;
}

/** Park each verified re-emitted finding instead of posting another answer comment. */
export async function parkVerifiedCandidates(
  pr: string,
  pushedSha: string,
  candidates: readonly ParkCandidate[],
  meta: ReconcileProbeMetadata,
): Promise<number> {
  for (const { answer, bodySourced, decision } of candidates) {
    const res = await runDriveState(["park-verified-finding", pr], {
      stdin: JSON.stringify({
        fingerprint: answer.fingerprint,
        head: pushedSha,
        verified: answer.verified,
        bodySourced,
        ...(meta.reviewedSha === undefined
          ? {}
          : { reviewedSha: meta.reviewedSha }),
        backlogFingerprints: [...meta.backlogFingerprints],
        winddownDeferred: [...meta.winddownDeferred],
        reason: answer.reason,
      }),
      stderr: "pipe",
      timeoutSec: helperTimeoutSeconds(),
    });
    if (res.code !== 0) {
      if (res.stderr) process.stderr.write(res.stderr);
      return res.code;
    }
    console.error(
      `answer-summary-finding.ts: parked ${answer.fingerprint} instead of posting another answer (${decision.trigger}: ${decision.reason})`,
    );
  }
  return 0;
}
