import type { MergePolicy } from "./pull-readiness.ts";

/** How long a head and the reviewer both have to be quiet before an alarm. */
const GRACE_MS = 30 * 60_000;
const DEFAULT_SILENT_PULLS = 3;

export interface ReviewerWaiting {
  readonly head: string;
  readonly since: number;
  /** An old read can sustain an incident, but cannot open one. */
  readonly fresh: boolean;
}

export interface ReviewerHealth {
  readonly waitingHeads: number;
  readonly lastReportAtMs: number | null;
  readonly silentSinceMs: number | null;
  readonly recoveredAtMs: number | null;
}

export function configuredReviewer(policy: MergePolicy | null | undefined) {
  if (!policy?.reviewerPattern) return undefined;
  const { reviewerApp, reviewerPattern, reviewWitness } = policy;
  return {
    key: JSON.stringify([
      reviewerApp,
      reviewerPattern,
      reviewWitness?.mode,
      reviewWitness?.requireBot,
      [...(reviewWitness?.logins ?? [])].sort(),
      reviewWitness?.stickyMarker,
      reviewWitness?.shaMarker,
    ]),
    reviewer: reviewerApp ?? reviewerPattern,
    threshold: policy.reviewerSilentPulls ?? DEFAULT_SILENT_PULLS,
  };
}

function latestReport(previous: number, report: number | null, now: number) {
  const reported = report !== null && report <= now ? report : 0;
  return Math.max(previous, reported) || null;
}

function clearedByReport(
  previous: ReviewerHealth | null,
  lastReportAtMs: number | null,
  now: number,
) {
  const since = previous?.silentSinceMs;
  // A fresh report published just before the alarm can arrive on a later poll.
  return (
    since != null &&
    lastReportAtMs !== null &&
    lastReportAtMs > now - GRACE_MS &&
    lastReportAtMs > (previous?.lastReportAtMs ?? 0)
  );
}

export function reviewHealth(
  previous: ReviewerHealth | null,
  pulls: readonly ReviewerWaiting[],
  report: number | null,
  now: number,
  threshold: number,
): ReviewerHealth {
  const lastReportAtMs = latestReport(
    previous?.lastReportAtMs ?? 0,
    report,
    now,
  );
  const waitingHeads = new Set(pulls.map(({ head }) => head)).size;
  const since = previous?.silentSinceMs ?? null;
  const cleared = clearedByReport(previous, lastReportAtMs, now);
  const overdue = new Set(
    pulls
      .filter(({ since, fresh }) => fresh && since <= now - GRACE_MS)
      .map(({ head }) => head),
  ).size;
  const silent =
    waitingHeads > 0 &&
    !cleared &&
    (since !== null ||
      (overdue >= threshold && (lastReportAtMs ?? 0) <= now - GRACE_MS));
  return {
    waitingHeads,
    lastReportAtMs,
    silentSinceMs: silent ? (since ?? now) : null,
    recoveredAtMs:
      cleared &&
      since !== null &&
      lastReportAtMs !== null &&
      lastReportAtMs > since
        ? lastReportAtMs
        : (previous?.recoveredAtMs ?? null),
  };
}
