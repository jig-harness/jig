/**
 * Assemble the complete read-only study report (structured JSON and plain-text
 * Markdown) from traced evidence, cost accounting, severity metrics, advisory
 * replay, and trial decision criteria.
 */
import type { CostVector, MeasurementSummary, WaitSummary } from "./costs.ts";
import { type DecisionReport, evaluateDecision } from "./decision.ts";
import { DISPOSITIONS, type EvidenceDataset } from "./evidence.ts";
import {
  type CostPerConfirmed,
  computeSampleMetrics,
  type SampleMetrics,
} from "./metrics.ts";
import { type Protocol, protocolDigest } from "./protocol.ts";
import {
  type AdvisoryReplayResult,
  replayAdvisoryAlternative,
} from "./replay.ts";
import { type TraceResult, traceDataset } from "./trace.ts";

export interface ReportSource {
  kind: "observation" | "demonstration";
  label: string;
}

export interface StudyReport {
  source: ReportSource;
  datasetName: string;
  protocol: Protocol;
  protocolDigest: string;
  trace: {
    totalChanges: number;
    ordinaryChanges: number;
    controlChanges: number;
    totalFindings: number;
    reraisesMerged: number;
    movedAnchors: number;
    repeatedEvidenceDeduplicated: number;
    sharedFixes: number;
    orphanEvents: TraceResult["orphanEvents"];
    orphanVerdicts: TraceResult["orphanVerdicts"];
    missingEventNotes: TraceResult["missingEventNotes"];
    detectedMissingEvents: Array<{
      changeId: string;
      cause?: string;
      detail: string;
    }>;
  };
  ordinary: {
    metrics: SampleMetrics;
    advisoryReplay: AdvisoryReplayResult;
  };
  controls: {
    metrics: SampleMetrics;
    advisoryReplay: AdvisoryReplayResult;
  };
  decision: DecisionReport;
}

function summarizeTrace(
  traced: TraceResult,
  ordinaryCount: number,
  controlCount: number,
): StudyReport["trace"] {
  const detectedMissingEvents: StudyReport["trace"]["detectedMissingEvents"] =
    [];
  for (const change of traced.changes) {
    for (const detail of change.missingEvents) {
      detectedMissingEvents.push({ changeId: change.id, detail });
    }
    for (const finding of change.findings) {
      for (const detail of finding.missingEvents) {
        detectedMissingEvents.push({
          changeId: change.id,
          cause: finding.cause,
          detail,
        });
      }
    }
  }
  const sharedFixIds = new Set<string>();
  let reraisesMerged = 0;
  let movedAnchors = 0;
  let repeatedEvidenceDeduplicated = 0;
  for (const finding of traced.findings) {
    reraisesMerged += finding.reraiseCount;
    if (finding.anchorMoved) movedAnchors++;
    repeatedEvidenceDeduplicated += finding.repeatedEvidenceCount;
    for (const id of finding.sharedFixIds) {
      sharedFixIds.add(`${finding.changeId}::${id}`);
    }
  }
  return {
    totalChanges: traced.changes.length,
    ordinaryChanges: ordinaryCount,
    controlChanges: controlCount,
    totalFindings: traced.findings.length,
    reraisesMerged,
    movedAnchors,
    repeatedEvidenceDeduplicated,
    sharedFixes: sharedFixIds.size,
    orphanEvents: traced.orphanEvents,
    orphanVerdicts: traced.orphanVerdicts,
    missingEventNotes: traced.missingEventNotes,
    detectedMissingEvents,
  };
}

/** Run the complete read-only analysis over a validated dataset and protocol. */
export function runStudy(
  dataset: EvidenceDataset,
  protocol: Protocol,
  source: ReportSource,
): StudyReport {
  const traced = traceDataset(dataset);
  const ordinaryChanges = traced.changes.filter((c) => c.sample === "ordinary");
  const controlChanges = traced.changes.filter((c) => c.sample !== "ordinary");

  const ordinaryMetrics = computeSampleMetrics(
    ordinaryChanges,
    protocol,
    "ordinary",
  );
  const ordinaryReplay = replayAdvisoryAlternative(
    ordinaryChanges,
    ordinaryMetrics,
    protocol,
  );
  const controlMetrics = computeSampleMetrics(
    controlChanges,
    protocol,
    "controls",
  );
  const controlReplay = replayAdvisoryAlternative(
    controlChanges,
    controlMetrics,
    protocol,
  );

  return {
    source,
    datasetName: dataset.datasetName,
    protocol,
    protocolDigest: protocolDigest(protocol),
    trace: summarizeTrace(
      traced,
      ordinaryChanges.length,
      controlChanges.length,
    ),
    ordinary: { metrics: ordinaryMetrics, advisoryReplay: ordinaryReplay },
    controls: { metrics: controlMetrics, advisoryReplay: controlReplay },
    decision: evaluateDecision(
      ordinaryMetrics,
      ordinaryReplay,
      controlChanges,
      controlReplay,
      protocol,
    ),
  };
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function mins(value: number): string {
  return `${value.toFixed(1)} min`;
}

function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes.toFixed(1)} min`;
  return `${(minutes / 60).toFixed(2)} h`;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function formatMeasure(
  m: MeasurementSummary,
  fmt: (n: number) => string,
): string {
  const completeness = m.complete
    ? `complete (${m.measuredCount}/${m.totalCount})`
    : `incomplete (${m.measuredCount}/${m.totalCount} measured, ${m.missingCount} missing)`;
  const est = m.estimatedCount > 0 ? `, ${m.estimatedCount} estimated` : "";
  const shared = m.sharedItemCount > 0 ? `, ${m.sharedItemCount} shared` : "";
  return `${fmt(m.measuredTotal)} [${completeness}${est}${shared}]`;
}

function formatWait(w: WaitSummary): string {
  const completeness = w.complete
    ? `complete (${w.observedCount}/${w.totalCount})`
    : `incomplete (${w.observedCount}/${w.totalCount} observed, ${w.missingCount} missing)`;
  const maxPart = w.maxWaitMs === null ? "" : `, max ${duration(w.maxWaitMs)}`;
  return `${duration(w.observedTotalMs)} total${maxPart} [${completeness}]`;
}

function formatCostVector(prefix: string, cv: CostVector): string[] {
  return [
    `${prefix}Reviewer spend:        ${formatMeasure(cv.reviewerSpendUsd, usd)}`,
    `${prefix}Responding agent:      ${formatMeasure(cv.respondingAgentSpendUsd, usd)}`,
    `${prefix}Observed human effort: ${formatMeasure(cv.observedHumanEffortMinutes, mins)}`,
    `${prefix}Elapsed wait (delay):  ${formatWait(cv.elapsedWait)}`,
  ];
}

function formatPerConfirmed(
  c: CostPerConfirmed,
  fmt: (n: number) => string,
): string {
  const sharedMissingPart =
    c.sharedMissingCount > 0 ? `, ${c.sharedMissingCount} missing` : "";
  const sharedNote =
    c.sharedExcludedEventCount > 0
      ? ` (+ ${c.sharedExcludedEventCount} cross-severity shared excluded: ${fmt(c.sharedExcludedTotal)}${sharedMissingPart})`
      : "";
  const missingEventsPart =
    c.missingEventCount > 0
      ? `, ${c.missingEventCount} missing lifecycle event(s)`
      : "";
  if (c.status === "defined" && c.costPerConfirmed !== null) {
    return `${fmt(c.costPerConfirmed)}/confirmed (${fmt(c.observedTotal)} / ${c.denominator} confirmed)${sharedNote}`;
  }
  if (c.status === "zero-confirmations") {
    return `totals only: ${fmt(c.observedTotal)} (0 independently confirmed findings — ratio undefined)${sharedNote}`;
  }
  return `totals only: ${fmt(c.observedTotal)} (${c.measuredCount}/${c.totalCount} measured, ${c.missingCount} missing${missingEventsPart}; ${c.denominator} confirmed)${sharedNote}`;
}

function formatHeader(report: StudyReport): string[] {
  const ord = report.ordinary.metrics;
  const banner =
    report.source.kind === "demonstration"
      ? `DEMONSTRATION ON SYNTHETIC DATA (${report.source.label}) — observes no real repository.`
      : `OBSERVATION REPORT (${report.source.label})`;
  return [
    banner,
    "",
    "# Review Finding Investigation & Repair Cost Report",
    "",
    `- Dataset: ${report.datasetName}`,
    `- Protocol digest: ${report.protocolDigest} (decision owner: ${report.protocol.decisionOwner})`,
    `- Changes: ${report.trace.ordinaryChanges} ordinary, ${report.trace.controlChanges} control(s) kept separate`,
    `- Traced findings: ${ord.findingCount} ordinary, ${report.controls.metrics.findingCount} control (${report.trace.totalFindings} total; reraises merged: ${report.trace.reraisesMerged}, moved anchors: ${report.trace.movedAnchors}, repeated evidence deduplicated: ${report.trace.repeatedEvidenceDeduplicated}, shared fixes: ${report.trace.sharedFixes})`,
    "",
  ];
}

function formatBoundaryDetails(boundary: {
  eventCount: number;
  respondingAgentSpendUsd: number;
  missingAgentSpendCount: number;
  observedHumanEffortMinutes: number;
  missingHumanEffortCount: number;
}): string {
  const agentMiss =
    boundary.missingAgentSpendCount > 0
      ? ` [${boundary.missingAgentSpendCount} missing]`
      : "";
  const humanMiss =
    boundary.missingHumanEffortCount > 0
      ? ` [${boundary.missingHumanEffortCount} missing]`
      : "";
  return `${boundary.eventCount} (${usd(boundary.respondingAgentSpendUsd)}${agentMiss} agent, ${mins(boundary.observedHumanEffortMinutes)}${humanMiss} human)`;
}

function formatObservedCosts(ord: SampleMetrics): string[] {
  const rej = ord.costAccounting.rejectedInvestigations;
  const unnec = ord.costAccounting.unnecessaryChanges;
  const extra = ord.costAccounting.attributableExtraRounds;
  const lines: string[] = [
    "## 1. Observed Costs & Effort (Ordinary Graded Sample)",
    "",
    "Active human effort is reported only where directly observed; elapsed wait measures delay and is never converted into active work.",
    "",
    ...formatCostVector("- ", ord.costAccounting.total),
    "",
    "### Downstream Waste & Rework Breakdown (Observed)",
    "",
    `- Investigation of rejected findings (${rej.findingCount} finding(s): ${rej.refutedCount} refuted, ${rej.confirmedCount} confirmed, ${rej.disputedOrUnknownCount} disputed/unknown; ${rej.eventCount} exclusive event(s)):`,
    `  responding agent ${formatMeasure(rej.costs.respondingAgentSpendUsd, usd)}, observed human ${formatMeasure(rej.costs.observedHumanEffortMinutes, mins)}, wait ${formatWait(rej.costs.elapsedWait)}`,
  ];
  if (rej.sharedBoundary.eventCount > 0) {
    lines.push(
      `  boundary-shared events excluded from exclusive total: ${formatBoundaryDetails(rej.sharedBoundary)}`,
    );
  }
  lines.push(
    `- Unnecessary changes (${unnec.findingCount} finding(s), ${unnec.eventCount} exclusive fix/revert event(s)):`,
    `  responding agent ${formatMeasure(unnec.costs.respondingAgentSpendUsd, usd)}, observed human ${formatMeasure(unnec.costs.observedHumanEffortMinutes, mins)}, wait ${formatWait(unnec.costs.elapsedWait)}`,
  );
  if (unnec.sharedBoundary.eventCount > 0) {
    lines.push(
      `  shared fixes spanning both unnecessary and valid findings (unallocated): ${formatBoundaryDetails(unnec.sharedBoundary)}`,
    );
  }
  lines.push(
    `- Attributable extra rounds (${extra.eventCount} extra-round event(s) across ${extra.findingCount} finding(s)):`,
    `  reviewer ${formatMeasure(extra.costs.reviewerSpendUsd, usd)}, responding agent ${formatMeasure(extra.costs.respondingAgentSpendUsd, usd)}, observed human ${formatMeasure(extra.costs.observedHumanEffortMinutes, mins)}, wait ${formatWait(extra.costs.elapsedWait)}`,
    "",
  );
  return lines;
}

function formatSeverityAndDispositions(
  ord: SampleMetrics,
  rep: AdvisoryReplayResult,
): string[] {
  const lines: string[] = [
    "## 2. Totals & Cost per Independently Confirmed Finding (Observed)",
    "",
    `- Sample coverage: ${ord.completeCoverageChangeCount}/${ord.changeCount} complete (both graded and complete spend); ${ord.gradedChangeCount}/${ord.changeCount} graded, ${ord.completeSpendChangeCount}/${ord.changeCount} complete spend`,
    `- Quality counts on the same graded sample (${ord.findingCount} findings): ${ord.confirmedFindings} independently confirmed (${ord.verifiedSevereFindings} verified severe), ${ord.falseAlarms} false alarms (refuted), ${ord.disputedClaims} disputed, ${ord.unknownOrUngradedClaims} unknown/ungraded, ${ord.unresolvedClaimsTotal} total unresolved; simulated advisory alternative valid findings lost: ${rep.simulatedEffects.validFindingsLost} (${rep.simulatedEffects.severeValidFindingsLost} verified severe)`,
    `- Overall reviewer spend / confirmed:        ${formatPerConfirmed(ord.overallCostPerConfirmed.reviewerSpendUsd, usd)}`,
    `- Overall responding spend / confirmed:      ${formatPerConfirmed(ord.overallCostPerConfirmed.respondingAgentSpendUsd, usd)}`,
    `- Overall observed human effort / confirmed: ${formatPerConfirmed(ord.overallCostPerConfirmed.observedHumanEffortMinutes, mins)}`,
    "",
    "| Severity | Findings | Confirmed | False alarms | Disputed | Unresolved | Responding spend / confirmed | Human effort / confirmed |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...ord.bySeverity.map(
      (row) =>
        `| ${row.severity} | ${row.totalFindings} | ${row.confirmedFindings} | ${row.refutedFindings} | ${row.disputedFindings} | ${row.unresolvedFindings} | ${formatPerConfirmed(row.respondingAgentSpend, usd)} | ${formatPerConfirmed(row.observedHumanEffort, mins)} |`,
    ),
    "",
    "### Author Disposition vs Independent Verdict (Ordinary Sample)",
    "",
    "| Author disposition | Confirmed | Refuted | Disputed | Unknown | Ungraded |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const disp of DISPOSITIONS) {
    const r = ord.dispositionByVerdict[disp];
    if (r.confirmed + r.refuted + r.disputed + r.unknown + r.ungraded === 0) {
      continue;
    }
    lines.push(
      `| ${disp} | ${r.confirmed} | ${r.refuted} | ${r.disputed} | ${r.unknown} | ${r.ungraded} |`,
    );
  }
  lines.push("");
  return lines;
}

function formatAdvisoryReplay(rep: AdvisoryReplayResult): string[] {
  const obs = rep.observedSummary;
  const sim = rep.simulatedEffects;
  const shareLine =
    sim.avoidableSpendShareOfResponding.low !== null &&
    sim.avoidableSpendShareOfResponding.high !== null
      ? `- Simulated share of observed responding spend avoided: ${pct(sim.avoidableSpendShareOfResponding.low)} to ${pct(sim.avoidableSpendShareOfResponding.high)}`
      : "- Simulated share of observed responding spend avoided: unavailable (incomplete or zero observed responding spend)";
  const agentMissing =
    sim.avoidableRespondingAgentSpendUsd.missingEvents > 0
      ? ` [${sim.avoidableRespondingAgentSpendUsd.missingEvents} event(s) missing spend]`
      : "";
  const humanMissing =
    sim.avoidableHumanEffortMinutes.missingEvents > 0
      ? ` [${sim.avoidableHumanEffortMinutes.missingEvents} event(s) missing observed effort]`
      : "";
  return [
    "## 3. Simulated Advisory Alternative Replay (Counterfactual — Not Observed)",
    "",
    "Rule replayed: a claim with a proof gap stays a question naming the missing proof; an actionable patch requires supporting evidence. No finding is suppressed.",
    "",
    `- Observed baseline: ${obs.actionablePatchFindings} actionable patches (${obs.proofGapActionablePatches} with a proof gap); observed responding spend ${formatMeasure(obs.observedRespondingAgentSpendUsd, usd)}; observed unnecessary-change exclusive spend ${usd(obs.observedUnnecessaryChangeAgentSpendUsd)}`,
    `- Simulated presentation shifts: ${sim.demotedToQuestionCount} demoted to question, ${sim.keptActionablePatchCount} kept as actionable patch`,
    `- Simulated quality impact: ${sim.falseAlarmPatchesPrevented} false-alarm patch(es) prevented, ${sim.harmfulPatchesAvoided} harmful/unnecessary patch(es) avoided on confirmed defects, ${sim.disputedOrUnknownPatchesDemoted} disputed/unknown patch(es) demoted, ${sim.validFindingsLost} valid finding(s) lost from actionable patches (${sim.severeValidFindingsLost} verified severe)`,
    `- Simulated avoidable responding agent spend: ${usd(sim.avoidableRespondingAgentSpendUsd.low)} (conservative low) to ${usd(sim.avoidableRespondingAgentSpendUsd.high)} (high incl. shared events)${agentMissing}`,
    shareLine,
    `- Simulated avoidable observed human effort: ${mins(sim.avoidableHumanEffortMinutes.low)} to ${mins(sim.avoidableHumanEffortMinutes.high)}${humanMissing}`,
    `- Simulated avoidable extra rounds: ${sim.avoidableExtraRounds.low} to ${sim.avoidableExtraRounds.high}`,
    "- Assumptions:",
    ...sim.assumptions.map((a) => `  - ${a}`),
    "- Unmeasured in historical replay:",
    ...sim.unmeasuredInReplay.map((g) => `  - ${g}`),
    "",
  ];
}

function appendCapped(
  lines: string[],
  heading: string,
  items: string[],
  limit = 10,
): void {
  if (items.length === 0) return;
  lines.push(`- ${heading} (${items.length}):`);
  for (const item of items.slice(0, limit)) lines.push(`  - ${item}`);
  if (items.length > limit) {
    lines.push(`  - ... and ${items.length - limit} more (see --json)`);
  }
}

function formatControlsAndGaps(report: StudyReport): string[] {
  const lines: string[] = [
    "## 4. Positive & Negative Controls (Reported Separately)",
    "",
  ];
  if (report.decision.controls.length === 0) {
    lines.push("- No controls present in this dataset.");
  } else {
    for (const ctrl of report.decision.controls) {
      lines.push(
        `- [${ctrl.passed ? "PASS" : "FAIL"}] ${ctrl.changeId} (${ctrl.sample}, ${ctrl.label}): ${ctrl.detail}`,
      );
    }
  }
  lines.push("", "## 5. Missing Evidence & Uncertainty", "");
  const ordCosts = report.ordinary.metrics.costAccounting;
  const missingMeasures = ordCosts.missingMeasurements.map(
    (m) => `${m.changeId}/${m.itemId} (${m.itemKind}): missing ${m.field}`,
  );
  const missingLifecycle = report.trace.detectedMissingEvents.map(
    (m) =>
      `${m.changeId}${m.cause !== undefined ? `/${m.cause}` : ""}: ${m.detail}`,
  );
  const orphanVerdicts = report.trace.orphanVerdicts.map(
    (v) => `${v.changeId}/${v.cause}`,
  );
  const startLen = lines.length;
  appendCapped(lines, "Missing measurements", missingMeasures);
  appendCapped(
    lines,
    "Missing or incomplete lifecycle events",
    missingLifecycle,
  );
  appendCapped(
    lines,
    "Orphan independent verdicts matching no finding",
    orphanVerdicts,
  );
  appendCapped(lines, "Measurement uncertainties", ordCosts.uncertainties);
  if (lines.length === startLen) {
    lines.push("- None detected in the ordinary sample.");
  }
  lines.push("");
  return lines;
}

function formatDecision(decision: DecisionReport): string[] {
  return [
    "## 6. Decision & Conditions for a Wider Trial",
    "",
    `- Outcome: **${decision.outcome}**`,
    `- Summary: ${decision.summary}`,
    "",
    "| Criterion | Basis | Threshold | Observed / Simulated | Status |",
    "| --- | --- | --- | --- | --- |",
    ...decision.criteria.map(
      (c) =>
        `| ${c.name} | ${c.basis} | ${c.threshold} | ${c.observedOrSimulated} | ${c.status} |`,
    ),
    "",
    "### Conditions Justifying a Wider Trial",
    "",
    ...decision.widerTrialConditions.map((cond) => `- ${cond}`),
    "",
    "### What This Report Cannot Claim",
    "",
    ...decision.whatThisCannotClaim.map((limit) => `- ${limit}`),
  ];
}

/** Render a human-readable report keeping observed costs and simulated effects separate. */
export function formatTextReport(report: StudyReport): string {
  return [
    ...formatHeader(report),
    ...formatObservedCosts(report.ordinary.metrics),
    ...formatSeverityAndDispositions(
      report.ordinary.metrics,
      report.ordinary.advisoryReplay,
    ),
    ...formatAdvisoryReplay(report.ordinary.advisoryReplay),
    ...formatControlsAndGaps(report),
    ...formatDecision(report.decision),
  ].join("\n");
}
