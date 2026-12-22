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
} from "./state/summary-answers.ts";

export interface SummaryAnswerInput {
  fingerprint: string;
  outcome: Outcome;
  reason: string;
  verified: boolean;
}

interface ReconcileProbeMetadata {
  reviewedSha?: string;
  backlogFingerprints: Set<string>;
  allBacklogFingerprints: Set<string>;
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
    allBacklogFingerprints: stringSet(report.allBacklogFingerprints),
    winddownDeferred: stringSet(report.winddownDeferred),
    bodyFingerprints: stringSet(report.bodyFingerprints),
  };
}

interface ParkCandidate {
  answer: SummaryAnswerInput;
  bodySourced: boolean;
  decision: Extract<SummaryReemissionDecision, { action: "park" }>;
}

/**
 * Partition fix-dependent answers into those that must be parked (verified
 * across two distinct heads, or body-sourced whose verified answer cannot count
 * at its reviewed head) and those that proceed through normal posting.
 */
export async function partitionAnswersForParking(
  pr: string,
  pushedSha: string,
  answers: readonly SummaryAnswerInput[],
  meta: ReconcileProbeMetadata,
): Promise<{ toPark: ParkCandidate[]; remaining: SummaryAnswerInput[] }> {
  const hasFixDependent = answers.some((a) => isFixDependentOutcome(a.outcome));
  if (!hasFixDependent || pushedSha === "") {
    return { toPark: [], remaining: [...answers] };
  }
  const snap = await readDriveStateSnapshot(pr);
  const summaryAnswers = snap?.ok ? snap.state.summaryAnswers : undefined;
  const toPark: ParkCandidate[] = [];
  const remaining: SummaryAnswerInput[] = [];
  for (const answer of answers) {
    if (!isFixDependentOutcome(answer.outcome)) {
      remaining.push(answer);
      continue;
    }
    const bodySourced =
      meta.bodyFingerprints.has(answer.fingerprint) &&
      !meta.allBacklogFingerprints.has(answer.fingerprint);
    const decision = decideSummaryReemission({
      fingerprint: answer.fingerprint,
      currentHead: pushedSha,
      currentVerified: answer.verified,
      history: summaryAnswers?.[answer.fingerprint] ?? [],
      bodySourced,
      ...(meta.reviewedSha === undefined
        ? {}
        : { reviewedSha: meta.reviewedSha }),
      reviewerPosition: (sha) => reviewerPosition(sha, meta.reviewedSha),
      backlogFingerprints: meta.backlogFingerprints,
      winddownDeferred: meta.winddownDeferred,
    });
    if (decision.action === "park") {
      toPark.push({ answer, bodySourced, decision });
    } else {
      remaining.push(answer);
    }
  }
  return { toPark, remaining };
}

/** Record each posted fix-dependent answer's head and verification status in drive state. */
export async function recordPostedFixAnswers(
  pr: string,
  pushedSha: string,
  answers: readonly SummaryAnswerInput[],
): Promise<number> {
  for (const answer of answers) {
    if (!isFixDependentOutcome(answer.outcome)) continue;
    const res = await runDriveState(["record-summary-answer", pr], {
      stdin: JSON.stringify({
        fingerprint: answer.fingerprint,
        head: pushedSha,
        verified: answer.verified,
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
