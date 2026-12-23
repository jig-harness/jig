import type { MergePolicy } from "./pull-readiness.ts";

/** How long a head and the reviewer both have to be quiet before an alarm. */
const GRACE_MS = 30 * 60_000;
export const DEFAULT_SILENT_PULLS = 3;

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

export function reviewHealth(
  previous: ReviewerHealth | null,
  pulls: readonly ReviewerWaiting[],
  report: number | null,
  now: number,
  threshold: number,
): ReviewerHealth {
  const reported = report !== null && report <= now ? report : 0;
  const lastReportAtMs =
    Math.max(previous?.lastReportAtMs ?? 0, reported) || null;
  const waitingHeads = new Set(pulls.map(({ head }) => head)).size;
  const since = previous?.silentSinceMs ?? null;
  const recovered =
    since !== null &&
    lastReportAtMs !== null &&
    lastReportAtMs > since - GRACE_MS &&
    lastReportAtMs > (previous?.lastReportAtMs ?? 0);
  const overdue = new Set(
    pulls
      .filter(({ since, fresh }) => fresh && since <= now - GRACE_MS)
      .map(({ head }) => head),
  ).size;
  const silent =
    waitingHeads > 0 &&
    !recovered &&
    (since !== null ||
      (overdue >= threshold && (lastReportAtMs ?? 0) <= now - GRACE_MS));
  return {
    waitingHeads,
    lastReportAtMs,
    silentSinceMs: silent ? (since ?? now) : null,
    recoveredAtMs: recovered
      ? lastReportAtMs
      : (previous?.recoveredAtMs ?? null),
  };
}
