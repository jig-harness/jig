// Scope: disruption budget measurement and rehearsal/canary probe evaluation
// per design/hub-rolling-upgrades.md ("Show progress and measure disruption").
// Times consecutive failed reads from the last successful probe before the
// outage to the first successful probe after it, passing ONLY when successful
// probes bracket the interval.
import type { FailedProbeSummary } from "@jig/protocol/rolling-upgrade-viewer";

/** Proposed rehearsal targets from design/hub-rolling-upgrades.md. */
export const DEFAULT_DISRUPTION_BUDGETS = {
  probeIntervalMs: 1_000,
  maxConsecutiveFailedReadsMs: 10_000,
  maxBlockedStartsMs: 30_000,
  canaryObservationMs: 15 * 60_000,
  canaryMinCompletedJobs: 1,
  dailyDiscoveryMs: 24 * 3_600_000,
  overlapLimitMs: 7 * 24 * 3_600_000,
} as const;

export interface ProbeSample {
  readonly kind: "read" | "eligible-start";
  readonly atMs: number;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface WindowMeasurement {
  readonly kind: "read" | "eligible-start";
  readonly passed: boolean;
  readonly bracketed: boolean;
  readonly maxOutageMs: number;
  readonly budgetMs: number;
  readonly failedSamples: number;
  readonly totalSamples: number;
  readonly failure?: FailedProbeSummary;
}

interface ProbeIntervalSummary {
  readonly maxOutageMs: number;
  readonly failedSamples: number;
  readonly bracketed: boolean;
  readonly unbracketedAtMs: number;
}

interface IntervalTracker {
  lastSuccessMs: number | undefined;
  failureStartMs: number | undefined;
  inFailure: boolean;
  maxOutageMs: number;
  failedSamples: number;
  unbracketed: boolean;
  unbracketedAtMs: number;
}

function advanceProbeTracker(
  tracker: IntervalTracker,
  sample: ProbeSample,
): void {
  if (!sample.ok) {
    tracker.failedSamples += 1;
    if (tracker.inFailure) return;
    tracker.inFailure = true;
    tracker.failureStartMs = tracker.lastSuccessMs;
    if (tracker.lastSuccessMs === undefined) {
      tracker.unbracketed = true;
      tracker.unbracketedAtMs = sample.atMs;
    }
    return;
  }
  if (tracker.inFailure) {
    if (tracker.failureStartMs === undefined) {
      tracker.unbracketed = true;
      tracker.unbracketedAtMs = sample.atMs;
    } else {
      tracker.maxOutageMs = Math.max(
        tracker.maxOutageMs,
        sample.atMs - tracker.failureStartMs,
      );
    }
    tracker.inFailure = false;
    tracker.failureStartMs = undefined;
  }
  tracker.lastSuccessMs = sample.atMs;
}

function summarizeProbeIntervals(
  filtered: readonly ProbeSample[],
): ProbeIntervalSummary {
  const tracker: IntervalTracker = {
    lastSuccessMs: undefined,
    failureStartMs: undefined,
    inFailure: false,
    maxOutageMs: 0,
    failedSamples: 0,
    unbracketed: !filtered[0]?.ok || !filtered.at(-1)?.ok,
    unbracketedAtMs: filtered[0]?.atMs ?? 1,
  };

  for (const sample of filtered) {
    advanceProbeTracker(tracker, sample);
  }

  if (tracker.inFailure) {
    const last = filtered.at(-1);
    tracker.unbracketed = true;
    tracker.unbracketedAtMs = last?.atMs ?? 1;
    if (tracker.failureStartMs !== undefined && last) {
      tracker.maxOutageMs = Math.max(
        tracker.maxOutageMs,
        last.atMs - tracker.failureStartMs,
      );
    }
  }

  return {
    maxOutageMs: tracker.maxOutageMs,
    failedSamples: tracker.failedSamples,
    bracketed: !tracker.unbracketed,
    unbracketedAtMs: tracker.unbracketedAtMs,
  };
}

/** Measures the longest failure interval for one probe kind from the last
 * successful probe before each outage to the first successful probe after it.
 * Fails with missing evidence when an outage is not bracketed by successes. */
export function evaluateProbeSeries(
  samples: readonly ProbeSample[],
  kind: "read" | "eligible-start",
  budgetMs: number,
): WindowMeasurement {
  const filtered = samples
    .filter((s) => s.kind === kind)
    .sort((a, b) => a.atMs - b.atMs);
  if (filtered.length === 0) {
    return {
      kind,
      passed: false,
      bracketed: false,
      maxOutageMs: 0,
      budgetMs,
      failedSamples: 0,
      totalSamples: 0,
      failure: {
        probeKind: kind,
        observedAtMs: 1,
        measuredDurationMs: 0,
        budgetMs,
        bracketed: false,
        reason: `Missing ${kind} probe evidence: zero samples collected.`,
      },
    };
  }

  const { maxOutageMs, failedSamples, bracketed, unbracketedAtMs } =
    summarizeProbeIntervals(filtered);
  if (!bracketed) {
    return {
      kind,
      passed: false,
      bracketed: false,
      maxOutageMs,
      budgetMs,
      failedSamples,
      totalSamples: filtered.length,
      failure: {
        probeKind: kind,
        observedAtMs: Math.max(1, unbracketedAtMs),
        measuredDurationMs: maxOutageMs,
        budgetMs,
        bracketed: false,
        reason: `Unbracketed ${kind} probe failure: successful probes must bracket the switch window.`,
      },
    };
  }
  if (maxOutageMs > budgetMs) {
    const last = filtered.at(-1);
    return {
      kind,
      passed: false,
      bracketed: true,
      maxOutageMs,
      budgetMs,
      failedSamples,
      totalSamples: filtered.length,
      failure: {
        probeKind: kind,
        observedAtMs: Math.max(1, last?.atMs ?? 1),
        measuredDurationMs: maxOutageMs,
        budgetMs,
        bracketed: true,
        reason: `${kind} outage measured ${maxOutageMs}ms from last success to first recovery, exceeding ${budgetMs}ms budget.`,
      },
    };
  }
  return {
    kind,
    passed: true,
    bracketed: true,
    maxOutageMs,
    budgetMs,
    failedSamples,
    totalSamples: filtered.length,
  };
}

export interface CanaryObservationInput {
  readonly hostId: string;
  readonly upgradedAtMs: number;
  readonly observedUntilMs: number;
  readonly completedAuthorizedJobs: number;
  readonly unplannedErrors: number;
  readonly minObservationMs?: number;
  readonly minCompletedJobs?: number;
}

export interface CanaryEvaluation {
  readonly passed: boolean;
  readonly elapsedMs: number;
  readonly failure?: FailedProbeSummary;
}

/** Verifies the first upgraded production host ran cleanly for at least 15 minutes
 * and completed at least one authorized job before promoting further batches. */
export function evaluateCanaryObservation(
  input: CanaryObservationInput,
): CanaryEvaluation {
  const minMs =
    input.minObservationMs ?? DEFAULT_DISRUPTION_BUDGETS.canaryObservationMs;
  const minJobs =
    input.minCompletedJobs ?? DEFAULT_DISRUPTION_BUDGETS.canaryMinCompletedJobs;
  const elapsedMs = Math.max(0, input.observedUntilMs - input.upgradedAtMs);

  if (input.unplannedErrors > 0) {
    return {
      passed: false,
      elapsedMs,
      failure: {
        probeKind: "canary",
        observedAtMs: Math.max(1, input.observedUntilMs),
        measuredDurationMs: elapsedMs,
        budgetMs: minMs,
        bracketed: true,
        reason: `Canary host ${input.hostId} recorded ${input.unplannedErrors} unplanned error(s).`,
      },
    };
  }
  if (elapsedMs < minMs) {
    return {
      passed: false,
      elapsedMs,
      failure: {
        probeKind: "canary",
        observedAtMs: Math.max(1, input.observedUntilMs),
        measuredDurationMs: elapsedMs,
        budgetMs: minMs,
        bracketed: false,
        reason: `Canary host ${input.hostId} observed for ${elapsedMs}ms (< ${minMs}ms required).`,
      },
    };
  }
  if (input.completedAuthorizedJobs < minJobs) {
    return {
      passed: false,
      elapsedMs,
      failure: {
        probeKind: "canary",
        observedAtMs: Math.max(1, input.observedUntilMs),
        measuredDurationMs: elapsedMs,
        budgetMs: minMs,
        bracketed: false,
        reason: `Canary host ${input.hostId} completed ${input.completedAuthorizedJobs} authorized job(s) (< ${minJobs} required).`,
      },
    };
  }
  return { passed: true, elapsedMs };
}

export interface OutageReport {
  readonly category: "single-host-pause" | "incompatible-outage";
  readonly closedAtMs: number;
  readonly reopenedAtMs: number;
  readonly measuredDowntimeMs: number;
  readonly approvedWindowMs: number;
  readonly withinApprovedWindow: boolean;
}

/** Reports single-host and incompatible outage downtime separately from admission
 * closure through successful reopening against the approved window. */
export function evaluateOutageDowntime(input: {
  readonly category: "single-host-pause" | "incompatible-outage";
  readonly closedAtMs: number;
  readonly reopenedAtMs: number;
  readonly approvedWindowStartMs: number;
  readonly approvedWindowEndMs: number;
}): OutageReport {
  const measuredDowntimeMs = Math.max(0, input.reopenedAtMs - input.closedAtMs);
  const approvedWindowMs = Math.max(
    0,
    input.approvedWindowEndMs - input.approvedWindowStartMs,
  );
  const withinApprovedWindow =
    input.closedAtMs >= input.approvedWindowStartMs &&
    input.reopenedAtMs <= input.approvedWindowEndMs &&
    measuredDowntimeMs <= approvedWindowMs;
  return {
    category: input.category,
    closedAtMs: input.closedAtMs,
    reopenedAtMs: input.reopenedAtMs,
    measuredDowntimeMs,
    approvedWindowMs,
    withinApprovedWindow,
  };
}
