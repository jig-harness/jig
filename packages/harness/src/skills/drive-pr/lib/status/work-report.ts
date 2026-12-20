import type { SummaryFinding } from "../../summary-findings.ts";
import type { StatusReport } from "./evaluate.ts";

export interface BacklogVerificationWitness {
  head: string;
  keys: string[];
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The carried findings a verification-only pass may inspect without opening a
 * normal round. Each input must be measured: absent evidence is not an empty
 * candidate set.
 */
export function backlogVerificationWitness(
  report: StatusReport,
): BacklogVerificationWitness | null {
  if (
    report.state !== "ROUND_READY" ||
    !report.reviewerPresent ||
    !FULL_SHA.test(report.apiHead) ||
    report.reviewedSha !== report.apiHead ||
    report.summaryCarriedForwardUnverifiedKeys === null ||
    report.parkedItemKeys === null ||
    report.summaryHeldKeys === null
  )
    return null;
  const excluded = new Set([
    ...report.parkedItemKeys,
    ...report.summaryHeldKeys,
  ]);
  const keys = report.summaryCarriedForwardUnverifiedKeys.filter(
    (key) => !excluded.has(key),
  );
  return keys.length === 0 ? null : { head: report.apiHead, keys };
}

/** Project the measured work into status JSON. Unmeasured fields stay null. */
export function workReport(
  report: StatusReport,
  backlogVerification: BacklogVerificationWitness | null = null,
) {
  return {
    unresolvedThreads: report.threadsOpen,
    parkedThreads: report.threadsParked,
    summaryFindings: report.summaryTotal,
    summaryUnaddressed: report.summaryUnaddressed,
    parkedSummaryFindings: report.summaryParked,
    // WHICH items, not just how many: a count cannot tell a resolved
    // thread replaced by a new one from a round that did nothing.
    unresolvedThreadKeys: report.openThreadKeys,
    unresolvedThreadVersions: report.openThreadVersions,
    summaryUnaddressedKeys: report.summaryUnaddressedKeys,
    summaryRedetectedKeys: report.summaryRedetectedKeys,
    summaryCarriedForwardUnverifiedKeys:
      report.summaryCarriedForwardUnverifiedKeys,
    summaryCarriedForwardVerifiedFixedKeys:
      report.summaryCarriedForwardVerifiedFixedKeys,
    summaryDeferredKeys: report.summaryDeferredKeys,
    summaryIgnoredBacklogKeys: report.summaryIgnoredBacklogKeys,
    summaryNotBlockingKeys: report.summaryNotBlockingKeys,
    summaryHeldUndispatchedKeys: report.summaryHeldUndispatchedKeys,
    parkedKeys: report.parkedItemKeys,
    backlogVerification,
    actionableParkKeys: report.actionableParkKeys,
    churnParkKeys: report.churnParkKeys,
    // The evidence `structuralEscalationDue` above is derived from —
    // published for visibility, the same reason the key sets beside
    // it are. NOT the recurrence result itself: this is only THIS
    // round's own live finding-anchor paths (threads AND summary-only
    // findings both, despite the field's name), so with more than one
    // file open it does not say which one is the file that recurred
    // — only what this round contributed to that question. See
    // SKILL.md § 1 on `work.unresolvedThreadPaths`.
    unresolvedThreadPaths: report.openThreadPaths,
  };
}

export function summaryBacklogKeys(
  findings: readonly SummaryFinding[],
  currentHead: string,
) {
  const backlog = findings
    .filter((finding) => finding.source === "backlog")
    .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  const keys = (predicate: (finding: SummaryFinding) => boolean) =>
    backlog.filter(predicate).map((finding) => finding.fingerprint);

  return {
    summaryRedetectedKeys: keys(
      (finding) =>
        !finding.addressed && finding.backlogEvidence === "re-detected",
    ),
    summaryCarriedForwardUnverifiedKeys: keys(
      (finding) =>
        !finding.addressed &&
        finding.backlogEvidence === "carried-forward-unverified",
    ),
    summaryCarriedForwardVerifiedFixedKeys: keys(
      (finding) =>
        finding.addressed &&
        finding.backlogEvidence === "carried-forward-unverified" &&
        finding.answerSha === currentHead &&
        (finding.answerOutcome === "accepted" ||
          finding.answerOutcome === "moot"),
    ),
    summaryDeferredKeys: keys(
      (finding) => finding.addressed && finding.answerOutcome === "deferred",
    ),
  };
}
