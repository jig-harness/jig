/**
 * Evaluate predeclared trial-justification criteria against the ordinary
 * graded sample and verify positive and negative controls separately.
 */
import { accountCosts } from "./costs.ts";
import type { SampleMetrics } from "./metrics.ts";
import type { Protocol } from "./protocol.ts";
import type { AdvisoryReplayResult, ReplayFindingOutcome } from "./replay.ts";
import type { TracedChange } from "./trace.ts";

export type TrialOutcome =
  | "justify-wider-trial"
  | "leave-unchanged"
  | "withhold";

export interface CriterionCheck {
  name: string;
  threshold: string;
  observedOrSimulated: string;
  status: "pass" | "fail" | "withheld";
  basis: "observed" | "simulated" | "control";
}

export interface ControlCheckResult {
  changeId: string;
  sample: "control-positive" | "control-negative";
  label: string;
  passed: boolean;
  detail: string;
}

export interface DecisionReport {
  outcome: TrialOutcome;
  decisionOwner: string;
  summary: string;
  criteria: CriterionCheck[];
  controls: ControlCheckResult[];
  widerTrialConditions: string[];
  whatThisCannotClaim: string[];
}

const WHAT_THIS_CANNOT_CLAIM = [
  "Does not prove how authors will respond to a question versus an actionable patch in live review.",
  "Does not measure extra reviewer spend if reviewers gather stronger proof before suggesting a patch.",
  "Never infers active human effort from wall-clock elapsed wait; unobserved human minutes stay unknown.",
  "Never changes reviewer publication, suppresses findings, applies patches, sets spend caps, or retires checks.",
  "Controls verify measurement integrity only and are never pooled into ordinary sample prevalence or cost denominators.",
];

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function checkPositiveControl(
  change: TracedChange,
  outcomes: ReplayFindingOutcome[],
): ControlCheckResult {
  const confirmedKept = outcomes.filter(
    (o) => o.classification === "confirmed-retained-actionable",
  ).length;
  const confirmedLost = outcomes.filter(
    (o) =>
      o.classification === "confirmed-demoted-valid-lost" ||
      o.classification === "confirmed-harmful-patch-avoided",
  ).length;
  const passed = confirmedKept >= 1 && confirmedLost === 0;
  return {
    changeId: change.id,
    sample: "control-positive",
    label: change.controlLabel ?? change.id,
    passed,
    detail: passed
      ? `${confirmedKept} confirmed well-evidenced finding(s) stayed actionable; 0 lost.`
      : `Expected >= 1 confirmed actionable finding kept and 0 lost, got kept=${confirmedKept}, lost=${confirmedLost}.`,
  };
}

function checkNegativeControl(
  change: TracedChange,
  outcomes: ReplayFindingOutcome[],
): ControlCheckResult {
  const confirmedCount = change.findings.filter(
    (f) => f.independentStatus === "confirmed",
  ).length;
  const leakedProofGapPatches = outcomes.filter(
    (o) => o.hadProofGap && o.advisoryAction === "kept-actionable-patch",
  ).length;
  const nullEffortCount = change.uniqueEvents.filter(
    (e) => e.humanEffortMinutes === null,
  ).length;
  const proofGapPatchCount = outcomes.filter(
    (o) => o.hadProofGap && o.proposedActionablePatch,
  ).length;
  const changeCosts = accountCosts([change]);
  const wallTimeLeak =
    nullEffortCount > 0 &&
    changeCosts.total.observedHumanEffortMinutes.missingCount < nullEffortCount;
  const passed =
    confirmedCount === 0 &&
    proofGapPatchCount > 0 &&
    leakedProofGapPatches === 0 &&
    nullEffortCount > 0 &&
    !wallTimeLeak;
  const demotedCount = outcomes.filter(
    (o) => o.advisoryAction === "demoted-to-question",
  ).length;
  return {
    changeId: change.id,
    sample: "control-negative",
    label: change.controlLabel ?? change.id,
    passed,
    detail: passed
      ? `0 false confirmations, ${demotedCount} proof-gap patch(es) kept as questions, and ${nullEffortCount} null-effort wait event(s) kept unobserved.`
      : `Failed negative control: confirmed=${confirmedCount}, leakedProofGapPatches=${leakedProofGapPatches}, wallTimeLeak=${String(wallTimeLeak)}.`,
  };
}

function checkControls(
  controlChanges: TracedChange[],
  controlReplay: AdvisoryReplayResult,
): ControlCheckResult[] {
  const outcomesByChange = new Map<string, ReplayFindingOutcome[]>();
  for (const item of controlReplay.findings) {
    const list = outcomesByChange.get(item.changeId) ?? [];
    list.push(item);
    outcomesByChange.set(item.changeId, list);
  }
  const results: ControlCheckResult[] = [];
  for (const change of controlChanges) {
    const outcomes = outcomesByChange.get(change.id) ?? [];
    if (change.sample === "control-positive") {
      results.push(checkPositiveControl(change, outcomes));
    } else if (change.sample === "control-negative") {
      results.push(checkNegativeControl(change, outcomes));
    }
  }
  return results;
}

function buildObservedCriteria(
  ordinaryMetrics: SampleMetrics,
  ordinaryReplay: AdvisoryReplayResult,
  controls: ControlCheckResult[],
  protocol: Protocol,
): CriterionCheck[] {
  const coverageShare =
    ordinaryMetrics.changeCount === 0
      ? 0
      : ordinaryMetrics.completeCoverageChangeCount /
        ordinaryMetrics.changeCount;
  const unresolvedShare =
    ordinaryMetrics.findingCount === 0
      ? 0
      : ordinaryMetrics.unresolvedClaimsTotal / ordinaryMetrics.findingCount;
  const criteria: CriterionCheck[] = [
    {
      name: "Graded ordinary sample size",
      threshold: `>= ${protocol.minGradedSample} changes`,
      observedOrSimulated: `${ordinaryMetrics.gradedChangeCount}/${ordinaryMetrics.changeCount} graded ordinary changes`,
      status:
        ordinaryMetrics.gradedChangeCount >= protocol.minGradedSample
          ? "pass"
          : "withheld",
      basis: "observed",
    },
    {
      name: "Spend and grading coverage",
      threshold: `>= ${pct(protocol.minCoverage)}`,
      observedOrSimulated: `${pct(coverageShare)} (${ordinaryMetrics.completeCoverageChangeCount}/${ordinaryMetrics.changeCount} with both grading and complete spend; graded ${ordinaryMetrics.gradedChangeCount}/${ordinaryMetrics.changeCount}, complete spend ${ordinaryMetrics.completeSpendChangeCount}/${ordinaryMetrics.changeCount})`,
      status: coverageShare >= protocol.minCoverage ? "pass" : "withheld",
      basis: "observed",
    },
    {
      name: "Unresolved or disputed claim share",
      threshold: `<= ${pct(protocol.maxUnresolvedShare)}`,
      observedOrSimulated: `${ordinaryMetrics.unresolvedClaimsTotal}/${ordinaryMetrics.findingCount} (${pct(unresolvedShare)})`,
      status:
        unresolvedShare <= protocol.maxUnresolvedShare ? "pass" : "withheld",
      basis: "observed",
    },
    {
      name: "Observed proof-gap actionable patches",
      threshold: `>= ${protocol.minProofGapPatches}`,
      observedOrSimulated: `${ordinaryReplay.observedSummary.proofGapActionablePatches} of ${ordinaryReplay.observedSummary.actionablePatchFindings} actionable patches`,
      status:
        ordinaryReplay.observedSummary.proofGapActionablePatches >=
        protocol.minProofGapPatches
          ? "pass"
          : "withheld",
      basis: "observed",
    },
  ];
  const positiveControls = controls.filter(
    (control) => control.sample === "control-positive",
  );
  const negativeControls = controls.filter(
    (control) => control.sample === "control-negative",
  );
  if (
    controls.length > 0 ||
    positiveControls.length > 0 ||
    negativeControls.length > 0
  ) {
    const failedCount = controls.filter((c) => !c.passed).length;
    const bothClassesPresent =
      positiveControls.length > 0 && negativeControls.length > 0;
    criteria.push({
      name: "Positive and negative controls",
      threshold:
        "at least one positive and negative control; all controls pass",
      observedOrSimulated: `${controls.length - failedCount}/${controls.length} controls passed (${positiveControls.length} positive, ${negativeControls.length} negative)`,
      status: bothClassesPresent && failedCount === 0 ? "pass" : "withheld",
      basis: "control",
    });
  } else {
    criteria.push({
      name: "Positive and negative controls",
      threshold:
        "at least one positive and negative control; all controls pass",
      observedOrSimulated: "0/0 controls passed (0 positive, 0 negative)",
      status: "withheld",
      basis: "control",
    });
  }
  return criteria;
}

function buildSimulatedCriteria(
  ordinaryMetrics: SampleMetrics,
  ordinaryReplay: AdvisoryReplayResult,
  protocol: Protocol,
): CriterionCheck[] {
  const sim = ordinaryReplay.simulatedEffects;
  const lowShare = sim.avoidableSpendShareOfResponding.low;
  const highShare = sim.avoidableSpendShareOfResponding.high;
  const shareUnavailable = lowShare === null || highShare === null;

  return [
    {
      name: "Verified severe findings lost (simulated)",
      threshold: `<= ${protocol.maxSevereFindingsLost} (${protocol.severeLevels.join("/")})`,
      observedOrSimulated: `${sim.severeValidFindingsLost} of ${ordinaryMetrics.verifiedSevereFindings} verified severe findings`,
      status:
        sim.severeValidFindingsLost <= protocol.maxSevereFindingsLost
          ? "pass"
          : "fail",
      basis: "simulated",
    },
    {
      name: "Total valid findings lost (simulated)",
      threshold: `<= ${protocol.maxValidFindingsLost}`,
      observedOrSimulated: `${sim.validFindingsLost} of ${ordinaryMetrics.confirmedFindings} confirmed findings`,
      status:
        sim.validFindingsLost <= protocol.maxValidFindingsLost
          ? "pass"
          : "fail",
      basis: "simulated",
    },
    {
      name: "Conservative avoidable responding spend share (simulated)",
      threshold: `>= ${pct(protocol.minAvoidableSpendShare)}`,
      observedOrSimulated: shareUnavailable
        ? "unavailable (incomplete responding spend or zero observed responding spend)"
        : `${pct(lowShare)} low bound (up to ${pct(highShare)} high bound)`,
      status: shareUnavailable
        ? "withheld"
        : lowShare >= protocol.minAvoidableSpendShare
          ? "pass"
          : "fail",
      basis: "simulated",
    },
  ];
}

function buildCriteria(
  ordinaryMetrics: SampleMetrics,
  ordinaryReplay: AdvisoryReplayResult,
  controls: ControlCheckResult[],
  protocol: Protocol,
): CriterionCheck[] {
  return [
    ...buildObservedCriteria(
      ordinaryMetrics,
      ordinaryReplay,
      controls,
      protocol,
    ),
    ...buildSimulatedCriteria(ordinaryMetrics, ordinaryReplay, protocol),
  ];
}

function selectOutcome(criteria: CriterionCheck[]): {
  outcome: TrialOutcome;
  summary: string;
} {
  const withheld = criteria
    .filter((c) => c.status === "withheld")
    .map((c) => c.name);
  if (withheld.length > 0) {
    return {
      outcome: "withhold",
      summary: `Withhold judgement: insufficient or incomplete evidence (${withheld.join("; ")}).`,
    };
  }
  const failed = criteria.filter((c) => c.status === "fail").map((c) => c.name);
  if (failed.length > 0) {
    return {
      outcome: "leave-unchanged",
      summary: `Leave reviewer presentation unchanged: predeclared trial bar not met (${failed.join("; ")}).`,
    };
  }
  return {
    outcome: "justify-wider-trial",
    summary:
      "Justifies a wider advisory trial: predeclared coverage, zero-loss/tolerance, and conservative avoidable-cost thresholds are met on the ordinary graded sample.",
  };
}

/** Decide whether the study justifies a wider trial, leaves review unchanged, or withholds judgement. */
export function evaluateDecision(
  ordinaryMetrics: SampleMetrics,
  ordinaryReplay: AdvisoryReplayResult,
  controlChanges: TracedChange[],
  controlReplay: AdvisoryReplayResult,
  protocol: Protocol,
): DecisionReport {
  const controls = checkControls(controlChanges, controlReplay);
  const criteria = buildCriteria(
    ordinaryMetrics,
    ordinaryReplay,
    controls,
    protocol,
  );
  const { outcome, summary } = selectOutcome(criteria);

  return {
    outcome,
    decisionOwner: protocol.decisionOwner,
    summary,
    criteria,
    controls,
    widerTrialConditions: [
      `Graded ordinary sample reaches at least ${protocol.minGradedSample} changes with >= ${pct(protocol.minCoverage)} complete spend and independent-grading coverage (positive and negative controls kept separate and passing).`,
      `Unresolved or disputed claims stay at or below ${pct(protocol.maxUnresolvedShare)} of ordinary findings.`,
      `At least ${protocol.minProofGapPatches} observed actionable patches have a proof gap, and requiring supporting evidence loses at most ${protocol.maxSevereFindingsLost} verified severe (${protocol.severeLevels.join("/")}) and ${protocol.maxValidFindingsLost} total confirmed findings.`,
      `Conservative simulated avoidable responding-agent spend (excluding disputed/ungraded claims and keeping verification work) is at least ${pct(protocol.minAvoidableSpendShare)} of observed responding-agent spend.`,
      "A live wider trial stays advisory, measures actual author response to questions versus patches, instruments reviewer-side proof-gathering cost, and records observed human effort rather than wall time.",
    ],
    whatThisCannotClaim: [...WHAT_THIS_CANNOT_CLAIM],
  };
}
