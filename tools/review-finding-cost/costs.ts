/**
 * Separate reviewer spend, responding agent spend, observed human effort, and
 * elapsed wait without ever inferring active work from wall time or double
 * counting shared fixes and shared extra rounds.
 */
import type { LifecycleEvent, ReviewerRunRecord } from "./evidence.ts";
import type { TracedChange, TracedFinding } from "./trace.ts";

export interface MeasurementSummary {
  measuredTotal: number;
  measuredCount: number;
  totalCount: number;
  missingCount: number;
  estimatedCount: number;
  complete: boolean;
  sharedItemCount: number;
  uncertainties: string[];
}

export interface WaitSummary {
  observedTotalMs: number;
  maxWaitMs: number | null;
  observedCount: number;
  totalCount: number;
  missingCount: number;
  complete: boolean;
}

export interface CostVector {
  reviewerSpendUsd: MeasurementSummary;
  respondingAgentSpendUsd: MeasurementSummary;
  observedHumanEffortMinutes: MeasurementSummary;
  elapsedWait: WaitSummary;
}

export interface SharedCostBoundary {
  eventCount: number;
  respondingAgentSpendUsd: number;
  missingAgentSpendCount: number;
  observedHumanEffortMinutes: number;
  missingHumanEffortCount: number;
}

export interface BreakdownBucket {
  findingCount: number;
  eventCount: number;
  sharedEventCount: number;
  costs: CostVector;
  sharedBoundary: SharedCostBoundary;
}

export interface RejectedInvestigationBreakdown extends BreakdownBucket {
  refutedCount: number;
  confirmedCount: number;
  disputedOrUnknownCount: number;
}

export interface MissingMeasurement {
  changeId: string;
  itemId: string;
  itemKind: "reviewer-run" | "event";
  field:
    | "spendUsd"
    | "respondingAgentSpendUsd"
    | "humanEffortMinutes"
    | "elapsedWaitMs";
}

export interface CostAccounting {
  total: CostVector;
  rejectedInvestigations: RejectedInvestigationBreakdown;
  unnecessaryChanges: BreakdownBucket;
  attributableExtraRounds: BreakdownBucket;
  uncertainties: string[];
  missingMeasurements: MissingMeasurement[];
}

interface IndexedEvent {
  changeId: string;
  event: LifecycleEvent;
  linkedFindingKeys: Set<string>;
}

interface IndexedRun {
  changeId: string;
  run: ReviewerRunRecord;
}

function summarizeWait(values: Array<number | null>): WaitSummary {
  let observedTotalMs = 0;
  let maxWaitMs: number | null = null;
  let observedCount = 0;
  for (const ms of values) {
    if (ms === null) continue;
    observedTotalMs += ms;
    observedCount++;
    maxWaitMs = maxWaitMs === null ? ms : Math.max(maxWaitMs, ms);
  }
  return {
    observedTotalMs,
    maxWaitMs,
    observedCount,
    totalCount: values.length,
    missingCount: values.length - observedCount,
    complete: observedCount === values.length,
  };
}

function summarizeRuns(runs: IndexedRun[]): MeasurementSummary {
  let measuredTotal = 0;
  let measuredCount = 0;
  let estimatedCount = 0;
  const uncertainties: string[] = [];
  for (const { run } of runs) {
    if (run.spendUsd !== null) {
      measuredTotal += run.spendUsd;
      measuredCount++;
      if (run.spendEstimated) estimatedCount++;
    }
    if (run.uncertainty !== undefined) {
      uncertainties.push(`${run.id}: ${run.uncertainty}`);
    }
  }
  return {
    measuredTotal,
    measuredCount,
    totalCount: runs.length,
    missingCount: runs.length - measuredCount,
    estimatedCount,
    complete: measuredCount === runs.length,
    sharedItemCount: 0,
    uncertainties,
  };
}

function summarizeEvents(events: IndexedEvent[]): {
  respondingAgentSpendUsd: MeasurementSummary;
  observedHumanEffortMinutes: MeasurementSummary;
} {
  let agentTotal = 0;
  let agentMeasured = 0;
  let agentEstimated = 0;
  let humanTotal = 0;
  let humanMeasured = 0;
  let sharedEvents = 0;
  const uncertainties: string[] = [];

  for (const { event, linkedFindingKeys } of events) {
    if (linkedFindingKeys.size > 1) sharedEvents++;
    if (event.respondingAgentSpendUsd !== null) {
      agentTotal += event.respondingAgentSpendUsd;
      agentMeasured++;
      if (event.spendEstimated) agentEstimated++;
    }
    if (event.humanEffortMinutes !== null) {
      humanTotal += event.humanEffortMinutes;
      humanMeasured++;
    }
    if (event.uncertainty !== undefined) {
      uncertainties.push(`${event.id}: ${event.uncertainty}`);
    }
  }
  return {
    respondingAgentSpendUsd: {
      measuredTotal: agentTotal,
      measuredCount: agentMeasured,
      totalCount: events.length,
      missingCount: events.length - agentMeasured,
      estimatedCount: agentEstimated,
      complete: agentMeasured === events.length,
      sharedItemCount: sharedEvents,
      uncertainties: [...uncertainties],
    },
    observedHumanEffortMinutes: {
      measuredTotal: humanTotal,
      measuredCount: humanMeasured,
      totalCount: events.length,
      missingCount: events.length - humanMeasured,
      estimatedCount: 0,
      complete: humanMeasured === events.length,
      sharedItemCount: sharedEvents,
      uncertainties: [...uncertainties],
    },
  };
}

function summarizeRunsAndEvents(
  runs: IndexedRun[],
  events: IndexedEvent[],
): CostVector {
  const waitValues = [
    ...runs.map((r) => r.run.elapsedWaitMs),
    ...events.map((e) => e.event.elapsedWaitMs),
  ];
  return {
    reviewerSpendUsd: summarizeRuns(runs),
    ...summarizeEvents(events),
    elapsedWait: summarizeWait(waitValues),
  };
}

function classifyBucketEvent(
  item: IndexedEvent,
  targetKeys: Set<string>,
): "none" | "exclusive" | "boundary" {
  let touchesTarget = false;
  let touchesOutside = false;
  for (const key of item.linkedFindingKeys) {
    if (targetKeys.has(key)) touchesTarget = true;
    else touchesOutside = true;
  }
  if (!touchesTarget) return "none";
  return touchesOutside ? "boundary" : "exclusive";
}

function summarizeBoundary(boundary: IndexedEvent[]): SharedCostBoundary {
  let respondingAgentSpendUsd = 0;
  let missingAgentSpendCount = 0;
  let observedHumanEffortMinutes = 0;
  let missingHumanEffortCount = 0;
  for (const { event } of boundary) {
    if (event.respondingAgentSpendUsd === null) missingAgentSpendCount++;
    else respondingAgentSpendUsd += event.respondingAgentSpendUsd;
    if (event.humanEffortMinutes === null) missingHumanEffortCount++;
    else observedHumanEffortMinutes += event.humanEffortMinutes;
  }
  return {
    eventCount: boundary.length,
    respondingAgentSpendUsd,
    missingAgentSpendCount,
    observedHumanEffortMinutes,
    missingHumanEffortCount,
  };
}

function isFindingUnnecessaryWhole(finding: TracedFinding): boolean {
  return (
    finding.isUnnecessaryChange &&
    !(
      finding.independentStatus === "confirmed" &&
      finding.patchVerdict === "valid"
    )
  );
}

function finishBucket(
  findingCount: number,
  exclusive: IndexedEvent[],
  boundary: IndexedEvent[],
  runs: IndexedRun[] = [],
): BreakdownBucket {
  const sharedInternal = exclusive.filter(
    (item) => item.linkedFindingKeys.size > 1,
  ).length;
  return {
    findingCount,
    eventCount: exclusive.length,
    sharedEventCount: sharedInternal + boundary.length,
    costs: summarizeRunsAndEvents(runs, exclusive),
    sharedBoundary: summarizeBoundary(boundary),
  };
}

function buildUnnecessaryChangesBucket(
  allFindings: TracedFinding[],
  allEvents: IndexedEvent[],
): BreakdownBucket {
  const wholeUnnecessaryKeys = new Set(
    allFindings.filter(isFindingUnnecessaryWhole).map((f) => f.key),
  );
  const touchedFindingKeys = new Set(wholeUnnecessaryKeys);
  const exclusive: IndexedEvent[] = [];
  const boundary: IndexedEvent[] = [];

  for (const item of allEvents) {
    if (item.event.kind !== "fix" && item.event.kind !== "revert-or-undo") {
      continue;
    }
    const role = classifyBucketEvent(item, wholeUnnecessaryKeys);
    if (role === "boundary") {
      boundary.push(item);
      continue;
    }
    if (item.event.kind === "revert-or-undo" || item.event.unnecessaryChange) {
      exclusive.push(item);
      for (const key of item.linkedFindingKeys) touchedFindingKeys.add(key);
      continue;
    }
    if (role === "exclusive") exclusive.push(item);
  }
  return finishBucket(touchedFindingKeys.size, exclusive, boundary);
}

function buildBucket(
  targetKeys: Set<string>,
  allEvents: IndexedEvent[],
  kinds: Set<LifecycleEvent["kind"]>,
  runs: IndexedRun[] = [],
): BreakdownBucket {
  const exclusive: IndexedEvent[] = [];
  const boundary: IndexedEvent[] = [];
  for (const item of allEvents) {
    if (!kinds.has(item.event.kind)) continue;
    const role = classifyBucketEvent(item, targetKeys);
    if (role === "exclusive") exclusive.push(item);
    else if (role === "boundary") boundary.push(item);
  }
  return finishBucket(targetKeys.size, exclusive, boundary, runs);
}

function collectRunGaps(
  changeId: string,
  run: ReviewerRunRecord,
  missing: MissingMeasurement[],
  uncertainties: string[],
): void {
  if (run.spendUsd === null) {
    missing.push({
      changeId,
      itemId: run.id,
      itemKind: "reviewer-run",
      field: "spendUsd",
    });
  }
  if (run.elapsedWaitMs === null) {
    missing.push({
      changeId,
      itemId: run.id,
      itemKind: "reviewer-run",
      field: "elapsedWaitMs",
    });
  }
  if (run.spendEstimated) {
    uncertainties.push(
      `${changeId}/${run.id}: reviewer spend is estimated, not directly metered`,
    );
  }
  if (run.uncertainty !== undefined) {
    uncertainties.push(`${changeId}/${run.id}: ${run.uncertainty}`);
  }
}

function collectEventGaps(
  changeId: string,
  event: LifecycleEvent,
  missing: MissingMeasurement[],
  uncertainties: string[],
): void {
  if (event.respondingAgentSpendUsd === null) {
    missing.push({
      changeId,
      itemId: event.id,
      itemKind: "event",
      field: "respondingAgentSpendUsd",
    });
  }
  if (event.humanEffortMinutes === null) {
    missing.push({
      changeId,
      itemId: event.id,
      itemKind: "event",
      field: "humanEffortMinutes",
    });
  }
  if (event.elapsedWaitMs === null) {
    missing.push({
      changeId,
      itemId: event.id,
      itemKind: "event",
      field: "elapsedWaitMs",
    });
  }
  if (event.spendEstimated) {
    uncertainties.push(
      `${changeId}/${event.id}: responding agent spend is estimated, not directly metered`,
    );
  }
  if (event.uncertainty !== undefined) {
    uncertainties.push(`${changeId}/${event.id}: ${event.uncertainty}`);
  }
}

function indexChanges(changes: TracedChange[]) {
  const allRuns: IndexedRun[] = [];
  const allEvents: IndexedEvent[] = [];
  const allFindings: TracedFinding[] = [];
  const missingMeasurements: MissingMeasurement[] = [];
  const uncertainties: string[] = [];

  for (const change of changes) {
    const keyByEventId = new Map<string, Set<string>>();
    for (const finding of change.findings) {
      allFindings.push(finding);
      for (const ev of finding.events) {
        const set = keyByEventId.get(ev.id) ?? new Set<string>();
        set.add(finding.key);
        keyByEventId.set(ev.id, set);
      }
    }
    for (const run of change.reviewerRuns) {
      allRuns.push({ changeId: change.id, run });
      collectRunGaps(change.id, run, missingMeasurements, uncertainties);
    }
    for (const event of change.uniqueEvents) {
      allEvents.push({
        changeId: change.id,
        event,
        linkedFindingKeys: keyByEventId.get(event.id) ?? new Set<string>(),
      });
      collectEventGaps(change.id, event, missingMeasurements, uncertainties);
    }
  }
  return {
    allRuns,
    allEvents,
    allFindings,
    missingMeasurements,
    uncertainties,
  };
}

/** Account all reviewer spend, responding agent spend, human effort, and wait across traced changes. */
export function accountCosts(changes: TracedChange[]): CostAccounting {
  const {
    allRuns,
    allEvents,
    allFindings,
    missingMeasurements,
    uncertainties,
  } = indexChanges(changes);

  const rejected = allFindings.filter((f) => f.disposition === "rejected");
  const rejectedBase = buildBucket(
    new Set(rejected.map((f) => f.key)),
    allEvents,
    new Set(["verification", "disposition"]),
  );
  const rejectedInvestigations: RejectedInvestigationBreakdown = {
    ...rejectedBase,
    refutedCount: rejected.filter((f) => f.independentStatus === "refuted")
      .length,
    confirmedCount: rejected.filter((f) => f.independentStatus === "confirmed")
      .length,
    disputedOrUnknownCount: rejected.filter(
      (f) =>
        f.independentStatus === "disputed" ||
        f.independentStatus === "unknown" ||
        f.independentStatus === "ungraded",
    ).length,
  };

  const unnecessaryChanges = buildUnnecessaryChangesBucket(
    allFindings,
    allEvents,
  );

  const extraEvents = allEvents.filter(
    (item) => item.event.kind === "extra-round",
  );
  const extraChangeRounds = new Set(
    extraEvents.map((item) => `${item.changeId}::${item.event.round}`),
  );
  const extraRuns = allRuns.filter((item) =>
    extraChangeRounds.has(`${item.changeId}::${item.run.round}`),
  );
  const extraKeys = new Set<string>();
  for (const item of extraEvents) {
    for (const key of item.linkedFindingKeys) extraKeys.add(key);
  }
  const attributableExtraRounds: BreakdownBucket = {
    findingCount: extraKeys.size,
    eventCount: extraEvents.length,
    sharedEventCount: extraEvents.filter(
      (item) => item.linkedFindingKeys.size > 1,
    ).length,
    costs: summarizeRunsAndEvents(extraRuns, extraEvents),
    sharedBoundary: {
      eventCount: 0,
      respondingAgentSpendUsd: 0,
      missingAgentSpendCount: 0,
      observedHumanEffortMinutes: 0,
      missingHumanEffortCount: 0,
    },
  };

  return {
    total: summarizeRunsAndEvents(allRuns, allEvents),
    rejectedInvestigations,
    unnecessaryChanges,
    attributableExtraRounds,
    uncertainties: [...new Set(uncertainties)],
    missingMeasurements,
  };
}
