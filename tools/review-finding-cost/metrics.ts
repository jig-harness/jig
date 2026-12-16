/**
 * Compute totals, cost per independently confirmed finding by severity with
 * explicit denominators (including zero-confirmation and incomplete cases),
 * and quality metrics over one consistent graded sample.
 */
import { accountCosts, type CostAccounting } from "./costs.ts";
import {
  DISPOSITIONS,
  type Disposition,
  type LifecycleEvent,
} from "./evidence.ts";
import { type Protocol, SEVERITIES, type Severity } from "./protocol.ts";
import type {
  IndependentStatus,
  TracedChange,
  TracedFinding,
} from "./trace.ts";

export interface CostPerConfirmed {
  observedTotal: number;
  denominator: number;
  costPerConfirmed: number | null;
  status: "defined" | "zero-confirmations" | "incomplete-measurements";
  measuredCount: number;
  totalCount: number;
  missingCount: number;
  sharedExcludedTotal: number;
}

export interface SeverityRow {
  severity: Severity;
  totalFindings: number;
  confirmedFindings: number;
  refutedFindings: number;
  disputedFindings: number;
  unknownOrUngradedFindings: number;
  unresolvedFindings: number;
  respondingAgentSpend: CostPerConfirmed;
  observedHumanEffort: CostPerConfirmed;
  sharedEventCount: number;
}

export interface SampleMetrics {
  sampleLabel: "ordinary" | "controls";
  changeCount: number;
  gradedChangeCount: number;
  completeSpendChangeCount: number;
  findingCount: number;
  confirmedFindings: number;
  verifiedSevereFindings: number;
  falseAlarms: number;
  disputedClaims: number;
  unknownOrUngradedClaims: number;
  unresolvedDispositionCount: number;
  unresolvedClaimsTotal: number;
  dispositionByVerdict: Record<Disposition, Record<IndependentStatus, number>>;
  overallCostPerConfirmed: {
    reviewerSpendUsd: CostPerConfirmed;
    respondingAgentSpendUsd: CostPerConfirmed;
    observedHumanEffortMinutes: CostPerConfirmed;
  };
  bySeverity: SeverityRow[];
  costAccounting: CostAccounting;
}

const INDEPENDENT_STATUSES: readonly IndependentStatus[] = [
  "confirmed",
  "refuted",
  "disputed",
  "unknown",
  "ungraded",
];

function buildCostPerConfirmed(
  observedTotal: number,
  denominator: number,
  measuredCount: number,
  totalCount: number,
  sharedExcludedTotal = 0,
): CostPerConfirmed {
  const missingCount = totalCount - measuredCount;
  if (missingCount > 0) {
    return {
      observedTotal,
      denominator,
      costPerConfirmed: null,
      status: "incomplete-measurements",
      measuredCount,
      totalCount,
      missingCount,
      sharedExcludedTotal,
    };
  }
  if (denominator === 0) {
    return {
      observedTotal,
      denominator: 0,
      costPerConfirmed: null,
      status: "zero-confirmations",
      measuredCount,
      totalCount,
      missingCount: 0,
      sharedExcludedTotal,
    };
  }
  return {
    observedTotal,
    denominator,
    costPerConfirmed: observedTotal / denominator,
    status: "defined",
    measuredCount,
    totalCount,
    missingCount: 0,
    sharedExcludedTotal,
  };
}

function buildDispositionMatrix(
  findings: TracedFinding[],
): Record<Disposition, Record<IndependentStatus, number>> {
  const matrix = {} as Record<Disposition, Record<IndependentStatus, number>>;
  for (const disp of DISPOSITIONS) {
    const row = {} as Record<IndependentStatus, number>;
    for (const status of INDEPENDENT_STATUSES) row[status] = 0;
    matrix[disp] = row;
  }
  for (const finding of findings) {
    matrix[finding.disposition][finding.independentStatus]++;
  }
  return matrix;
}

function isUnresolved(finding: TracedFinding): boolean {
  return (
    finding.independentStatus === "disputed" ||
    finding.independentStatus === "unknown" ||
    finding.independentStatus === "ungraded" ||
    finding.disposition === "unresolved"
  );
}

interface EventSeverityEntry {
  event: LifecycleEvent;
  severities: Set<Severity>;
}

function indexEventSeverities(changes: TracedChange[]): EventSeverityEntry[] {
  const entries: EventSeverityEntry[] = [];
  for (const change of changes) {
    const severitiesByEvent = new Map<string, Set<Severity>>();
    for (const finding of change.findings) {
      for (const ev of finding.events) {
        const set = severitiesByEvent.get(ev.id) ?? new Set<Severity>();
        set.add(finding.severity);
        severitiesByEvent.set(ev.id, set);
      }
    }
    for (const ev of change.uniqueEvents) {
      entries.push({
        event: ev,
        severities: severitiesByEvent.get(ev.id) ?? new Set<Severity>(),
      });
    }
  }
  return entries;
}

function buildSeverityRow(
  severity: Severity,
  findings: TracedFinding[],
  eventEntries: EventSeverityEntry[],
): SeverityRow {
  const group = findings.filter((f) => f.severity === severity);
  const confirmed = group.filter(
    (f) => f.independentStatus === "confirmed",
  ).length;
  let agentTotal = 0;
  let agentMeasured = 0;
  let agentCount = 0;
  let agentShared = 0;
  let humanTotal = 0;
  let humanMeasured = 0;
  let humanCount = 0;
  let humanShared = 0;
  let sharedEventCount = 0;

  for (const { event, severities } of eventEntries) {
    if (!severities.has(severity)) continue;
    if (severities.size > 1) {
      sharedEventCount++;
      agentShared += event.respondingAgentSpendUsd ?? 0;
      humanShared += event.humanEffortMinutes ?? 0;
      continue;
    }
    agentCount++;
    humanCount++;
    if (event.respondingAgentSpendUsd !== null) {
      agentTotal += event.respondingAgentSpendUsd;
      agentMeasured++;
    }
    if (event.humanEffortMinutes !== null) {
      humanTotal += event.humanEffortMinutes;
      humanMeasured++;
    }
  }

  return {
    severity,
    totalFindings: group.length,
    confirmedFindings: confirmed,
    refutedFindings: group.filter((f) => f.independentStatus === "refuted")
      .length,
    disputedFindings: group.filter((f) => f.independentStatus === "disputed")
      .length,
    unknownOrUngradedFindings: group.filter(
      (f) =>
        f.independentStatus === "unknown" || f.independentStatus === "ungraded",
    ).length,
    unresolvedFindings: group.filter(isUnresolved).length,
    respondingAgentSpend: buildCostPerConfirmed(
      agentTotal,
      confirmed,
      agentMeasured,
      agentCount,
      agentShared,
    ),
    observedHumanEffort: buildCostPerConfirmed(
      humanTotal,
      confirmed,
      humanMeasured,
      humanCount,
      humanShared,
    ),
    sharedEventCount,
  };
}

/** Compute quality counts, cross-tabs, and per-severity cost-per-confirmed-finding metrics. */
export function computeSampleMetrics(
  changes: TracedChange[],
  protocol: Protocol,
  sampleLabel: "ordinary" | "controls",
): SampleMetrics {
  const costAccounting = accountCosts(changes);
  const findings = changes.flatMap((c) => c.findings);
  const severeSet = new Set<Severity>(protocol.severeLevels);
  const confirmedFindings = findings.filter(
    (f) => f.independentStatus === "confirmed",
  ).length;
  const eventEntries = indexEventSeverities(changes);
  const totals = costAccounting.total;

  return {
    sampleLabel,
    changeCount: changes.length,
    gradedChangeCount: changes.filter((c) =>
      c.findings.every((f) => f.independentStatus !== "ungraded"),
    ).length,
    completeSpendChangeCount: changes.filter(
      (c) =>
        c.reviewerRuns.every((r) => r.spendUsd !== null) &&
        c.uniqueEvents.every((e) => e.respondingAgentSpendUsd !== null),
    ).length,
    findingCount: findings.length,
    confirmedFindings,
    verifiedSevereFindings: findings.filter(
      (f) => f.independentStatus === "confirmed" && severeSet.has(f.severity),
    ).length,
    falseAlarms: findings.filter((f) => f.independentStatus === "refuted")
      .length,
    disputedClaims: findings.filter((f) => f.independentStatus === "disputed")
      .length,
    unknownOrUngradedClaims: findings.filter(
      (f) =>
        f.independentStatus === "unknown" || f.independentStatus === "ungraded",
    ).length,
    unresolvedDispositionCount: findings.filter(
      (f) => f.disposition === "unresolved",
    ).length,
    unresolvedClaimsTotal: findings.filter(isUnresolved).length,
    dispositionByVerdict: buildDispositionMatrix(findings),
    overallCostPerConfirmed: {
      reviewerSpendUsd: buildCostPerConfirmed(
        totals.reviewerSpendUsd.measuredTotal,
        confirmedFindings,
        totals.reviewerSpendUsd.measuredCount,
        totals.reviewerSpendUsd.totalCount,
      ),
      respondingAgentSpendUsd: buildCostPerConfirmed(
        totals.respondingAgentSpendUsd.measuredTotal,
        confirmedFindings,
        totals.respondingAgentSpendUsd.measuredCount,
        totals.respondingAgentSpendUsd.totalCount,
      ),
      observedHumanEffortMinutes: buildCostPerConfirmed(
        totals.observedHumanEffortMinutes.measuredTotal,
        confirmedFindings,
        totals.observedHumanEffortMinutes.measuredCount,
        totals.observedHumanEffortMinutes.totalCount,
      ),
    },
    bySeverity: SEVERITIES.map((sev) =>
      buildSeverityRow(sev, findings, eventEntries),
    ),
    costAccounting,
  };
}
