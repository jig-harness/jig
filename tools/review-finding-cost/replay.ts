/**
 * Advisory counterfactual replay: a claim with a proof gap stays a question,
 * and an actionable patch requires supporting evidence. Observed costs and
 * simulated effects are reported strictly separately, with explicit bounds and
 * assumptions. Findings are never suppressed or hidden.
 */
import type { MeasurementSummary } from "./costs.ts";
import type { LifecycleEvent, Presentation } from "./evidence.ts";
import type { SampleMetrics } from "./metrics.ts";
import type { Protocol, Severity } from "./protocol.ts";
import type {
  IndependentStatus,
  TracedChange,
  TracedFinding,
} from "./trace.ts";

export type AdvisoryAction =
  | "kept-actionable-patch"
  | "demoted-to-question"
  | "already-question-or-comment";

export type ReplayClassification =
  | "confirmed-retained-actionable"
  | "confirmed-demoted-valid-lost"
  | "confirmed-harmful-patch-avoided"
  | "false-alarm-patch-prevented"
  | "disputed-or-unknown-patch-demoted"
  | "unchanged-non-patch";

export interface ReplayFindingOutcome {
  key: string;
  changeId: string;
  cause: string;
  severity: Severity;
  independentStatus: IndependentStatus;
  observedPresentation: Presentation;
  proposedActionablePatch: boolean;
  hadProofGap: boolean;
  advisoryAction: AdvisoryAction;
  classification: ReplayClassification;
  directAvoidableAgentSpendUsd: number | null;
  directAvoidableHumanMinutes: number | null;
  sharedAvoidableEventIds: string[];
}

export interface BoundedRange {
  low: number;
  high: number;
  missingEvents: number;
}

export interface AdvisoryReplayResult {
  observedSummary: {
    totalFindings: number;
    actionablePatchFindings: number;
    proofGapActionablePatches: number;
    observedReviewerSpendUsd: MeasurementSummary;
    observedRespondingAgentSpendUsd: MeasurementSummary;
    observedHumanEffortMinutes: MeasurementSummary;
    observedUnnecessaryChangeAgentSpendUsd: number;
  };
  simulatedEffects: {
    isSimulated: true;
    demotedToQuestionCount: number;
    keptActionablePatchCount: number;
    falseAlarmPatchesPrevented: number;
    harmfulPatchesAvoided: number;
    disputedOrUnknownPatchesDemoted: number;
    validFindingsLost: number;
    severeValidFindingsLost: number;
    validFindingsLostBySeverity: Record<Severity, number>;
    avoidableRespondingAgentSpendUsd: BoundedRange;
    avoidableHumanEffortMinutes: BoundedRange;
    avoidableExtraRounds: { low: number; high: number };
    avoidableSpendShareOfResponding: {
      low: number | null;
      high: number | null;
    };
    assumptions: string[];
    unmeasuredInReplay: string[];
  };
  findings: ReplayFindingOutcome[];
}

const AVOIDABLE_EVENT_KINDS = new Set<LifecycleEvent["kind"]>([
  "fix",
  "revert-or-undo",
  "extra-round",
]);

const REPLAY_ASSUMPTIONS = [
  "No finding is suppressed: a claim with a proof gap stays visible as a question naming the missing evidence.",
  "Conservative lower bound counts only exclusive fix, revert-or-undo, and extra-round events on prevented false alarms and harmful/unnecessary patches; verification spend is kept because answering a question still requires checking it.",
  "Upper bound adds shared fix/revert/extra-round events touching a prevented finding; disputed or ungraded claims are never counted as savings.",
  "Confirmed findings whose actionable patch had a proof gap are conservatively counted as valid findings lost from actionable patches, even though the question remains visible.",
];

const REPLAY_UNMEASURED = [
  "Whether authors would act on a question differently than on an actionable patch (requires a live trial).",
  "Additional reviewer spend needed if reviewers investigate deeper to close proof gaps before posting a patch.",
  "Human effort on events whose humanEffortMinutes was unobserved (null).",
];

function classifyFinding(finding: TracedFinding): {
  advisoryAction: AdvisoryAction;
  classification: ReplayClassification;
} {
  if (!finding.proposedActionablePatch) {
    return {
      advisoryAction: "already-question-or-comment",
      classification: "unchanged-non-patch",
    };
  }
  if (!finding.actionablePatchHadProofGap) {
    return {
      advisoryAction: "kept-actionable-patch",
      classification:
        finding.independentStatus === "confirmed"
          ? "confirmed-retained-actionable"
          : "unchanged-non-patch",
    };
  }
  if (finding.independentStatus === "refuted") {
    return {
      advisoryAction: "demoted-to-question",
      classification: "false-alarm-patch-prevented",
    };
  }
  if (finding.independentStatus === "confirmed") {
    const badPatch =
      finding.patchVerdict === "harmful" ||
      finding.patchVerdict === "unnecessary";
    return {
      advisoryAction: "demoted-to-question",
      classification: badPatch
        ? "confirmed-harmful-patch-avoided"
        : "confirmed-demoted-valid-lost",
    };
  }
  return {
    advisoryAction: "demoted-to-question",
    classification: "disputed-or-unknown-patch-demoted",
  };
}

interface EventLinkEntry {
  changeId: string;
  event: LifecycleEvent;
  keys: Set<string>;
}

function indexEventLinks(changes: TracedChange[]): EventLinkEntry[] {
  const entries: EventLinkEntry[] = [];
  for (const change of changes) {
    const linksByEvent = new Map<string, Set<string>>();
    for (const finding of change.findings) {
      for (const ev of finding.events) {
        const set = linksByEvent.get(ev.id) ?? new Set<string>();
        set.add(finding.key);
        linksByEvent.set(ev.id, set);
      }
    }
    for (const ev of change.uniqueEvents) {
      entries.push({
        changeId: change.id,
        event: ev,
        keys: linksByEvent.get(ev.id) ?? new Set<string>(),
      });
    }
  }
  return entries;
}

function buildOutcomes(allFindings: TracedFinding[], severeSet: Set<Severity>) {
  const outcomes: ReplayFindingOutcome[] = [];
  const preventedKeys = new Set<string>();
  const validLostBySeverity: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  let actionablePatchFindings = 0;
  let proofGapActionablePatches = 0;
  let severeValidFindingsLost = 0;

  for (const finding of allFindings) {
    if (finding.proposedActionablePatch) actionablePatchFindings++;
    if (finding.actionablePatchHadProofGap) proofGapActionablePatches++;
    const { advisoryAction, classification } = classifyFinding(finding);
    if (
      classification === "false-alarm-patch-prevented" ||
      classification === "confirmed-harmful-patch-avoided"
    ) {
      preventedKeys.add(finding.key);
    }
    if (
      classification === "confirmed-demoted-valid-lost" ||
      classification === "confirmed-harmful-patch-avoided"
    ) {
      validLostBySeverity[finding.severity]++;
      if (severeSet.has(finding.severity)) severeValidFindingsLost++;
    }
    outcomes.push({
      key: finding.key,
      changeId: finding.changeId,
      cause: finding.cause,
      severity: finding.severity,
      independentStatus: finding.independentStatus,
      observedPresentation: finding.appearances[0]?.presentation ?? "comment",
      proposedActionablePatch: finding.proposedActionablePatch,
      hadProofGap: finding.actionablePatchHadProofGap,
      advisoryAction,
      classification,
      directAvoidableAgentSpendUsd: null,
      directAvoidableHumanMinutes: null,
      sharedAvoidableEventIds: [],
    });
  }

  return {
    outcomes,
    preventedKeys,
    validLostBySeverity,
    actionablePatchFindings,
    proofGapActionablePatches,
    severeValidFindingsLost,
  };
}

function addSharedId(
  map: Map<string, string[]>,
  key: string,
  id: string,
): void {
  const list = map.get(key) ?? [];
  list.push(id);
  map.set(key, list);
}

function classifyPreventedEvent(
  keys: Set<string>,
  preventedKeys: Set<string>,
): "none" | "exclusive" | "shared-boundary" {
  let touchesPrevented = false;
  let touchesOther = false;
  for (const key of keys) {
    if (preventedKeys.has(key)) touchesPrevented = true;
    else touchesOther = true;
  }
  if (!touchesPrevented) return "none";
  return touchesOther ? "shared-boundary" : "exclusive";
}

function addRangeValue(
  range: BoundedRange,
  value: number | null,
  isExclusive: boolean,
): void {
  if (value === null) {
    range.missingEvents++;
    return;
  }
  range.high += value;
  if (isExclusive) range.low += value;
}

function recordFindingAttribution(
  event: LifecycleEvent,
  keys: Set<string>,
  preventedKeys: Set<string>,
  isExclusive: boolean,
  perFindingAgent: Map<string, number | null>,
  perFindingHuman: Map<string, number | null>,
  perFindingShared: Map<string, string[]>,
): void {
  if (isExclusive && keys.size === 1) {
    const [onlyKey] = keys;
    if (onlyKey === undefined) return;
    if (event.respondingAgentSpendUsd === null) {
      perFindingAgent.set(onlyKey, null);
    } else if (perFindingAgent.get(onlyKey) !== null) {
      perFindingAgent.set(
        onlyKey,
        (perFindingAgent.get(onlyKey) ?? 0) + event.respondingAgentSpendUsd,
      );
    }
    if (event.humanEffortMinutes === null) {
      perFindingHuman.set(onlyKey, null);
    } else if (perFindingHuman.get(onlyKey) !== null) {
      perFindingHuman.set(
        onlyKey,
        (perFindingHuman.get(onlyKey) ?? 0) + event.humanEffortMinutes,
      );
    }
    return;
  }
  for (const key of keys) {
    if (preventedKeys.has(key)) addSharedId(perFindingShared, key, event.id);
  }
}

function accumulateAvoidable(
  eventLinks: EventLinkEntry[],
  preventedKeys: Set<string>,
) {
  const agent: BoundedRange = { low: 0, high: 0, missingEvents: 0 };
  const human: BoundedRange = { low: 0, high: 0, missingEvents: 0 };
  const extraRoundRoles = new Map<string, { exclusive: boolean }>();
  const perFindingAgent = new Map<string, number | null>();
  const perFindingHuman = new Map<string, number | null>();
  const perFindingShared = new Map<string, string[]>();

  for (const { changeId, event, keys } of eventLinks) {
    if (!AVOIDABLE_EVENT_KINDS.has(event.kind)) continue;
    const role = classifyPreventedEvent(keys, preventedKeys);
    if (role === "none") continue;
    const isExclusive = role === "exclusive";

    addRangeValue(agent, event.respondingAgentSpendUsd, isExclusive);
    addRangeValue(human, event.humanEffortMinutes, isExclusive);
    if (event.kind === "extra-round") {
      const roundKey = JSON.stringify([changeId, event.revision, event.round]);
      const seen = extraRoundRoles.get(roundKey);
      if (seen === undefined) {
        extraRoundRoles.set(roundKey, { exclusive: isExclusive });
      } else if (isExclusive) {
        seen.exclusive = true;
      }
    }
    recordFindingAttribution(
      event,
      keys,
      preventedKeys,
      isExclusive,
      perFindingAgent,
      perFindingHuman,
      perFindingShared,
    );
  }

  const extraRounds = {
    low: [...extraRoundRoles.values()].filter((r) => r.exclusive).length,
    high: extraRoundRoles.size,
  };

  return {
    agent,
    human,
    extraRounds,
    perFindingAgent,
    perFindingHuman,
    perFindingShared,
  };
}

/** Replay the advisory evidence rule over traced changes, keeping observed costs and simulated effects strictly separate. */
export function replayAdvisoryAlternative(
  changes: TracedChange[],
  metrics: SampleMetrics,
  protocol: Protocol,
): AdvisoryReplayResult {
  const allFindings = changes.flatMap((c) => c.findings);
  const {
    outcomes,
    preventedKeys,
    validLostBySeverity,
    actionablePatchFindings,
    proofGapActionablePatches,
    severeValidFindingsLost,
  } = buildOutcomes(allFindings, new Set<Severity>(protocol.severeLevels));

  const {
    agent,
    human,
    extraRounds,
    perFindingAgent,
    perFindingHuman,
    perFindingShared,
  } = accumulateAvoidable(indexEventLinks(changes), preventedKeys);

  for (const outcome of outcomes) {
    if (!preventedKeys.has(outcome.key)) continue;
    const directAgent = perFindingAgent.get(outcome.key);
    const directHuman = perFindingHuman.get(outcome.key);
    outcome.directAvoidableAgentSpendUsd =
      directAgent === undefined ? 0 : directAgent;
    outcome.directAvoidableHumanMinutes =
      directHuman === undefined ? 0 : directHuman;
    outcome.sharedAvoidableEventIds = perFindingShared.get(outcome.key) ?? [];
  }

  const obsResponding = metrics.costAccounting.total.respondingAgentSpendUsd;
  const hasMissingLifecycleEvents = changes.some(
    (change) =>
      change.missingEvents.length > 0 ||
      change.findings.some((finding) => finding.missingEvents.length > 0),
  );
  const shareDefined =
    obsResponding.complete &&
    obsResponding.measuredTotal > 0 &&
    agent.missingEvents === 0 &&
    !hasMissingLifecycleEvents;

  return {
    observedSummary: {
      totalFindings: allFindings.length,
      actionablePatchFindings,
      proofGapActionablePatches,
      observedReviewerSpendUsd: metrics.costAccounting.total.reviewerSpendUsd,
      observedRespondingAgentSpendUsd: obsResponding,
      observedHumanEffortMinutes:
        metrics.costAccounting.total.observedHumanEffortMinutes,
      observedUnnecessaryChangeAgentSpendUsd:
        metrics.costAccounting.unnecessaryChanges.costs.respondingAgentSpendUsd
          .measuredTotal,
    },
    simulatedEffects: {
      isSimulated: true,
      demotedToQuestionCount: outcomes.filter(
        (o) => o.advisoryAction === "demoted-to-question",
      ).length,
      keptActionablePatchCount: outcomes.filter(
        (o) => o.advisoryAction === "kept-actionable-patch",
      ).length,
      falseAlarmPatchesPrevented: outcomes.filter(
        (o) => o.classification === "false-alarm-patch-prevented",
      ).length,
      harmfulPatchesAvoided: outcomes.filter(
        (o) => o.classification === "confirmed-harmful-patch-avoided",
      ).length,
      disputedOrUnknownPatchesDemoted: outcomes.filter(
        (o) => o.classification === "disputed-or-unknown-patch-demoted",
      ).length,
      validFindingsLost: Object.values(validLostBySeverity).reduce(
        (total, count) => total + count,
        0,
      ),
      severeValidFindingsLost,
      validFindingsLostBySeverity: validLostBySeverity,
      avoidableRespondingAgentSpendUsd: agent,
      avoidableHumanEffortMinutes: human,
      avoidableExtraRounds: extraRounds,
      avoidableSpendShareOfResponding: {
        low: shareDefined ? agent.low / obsResponding.measuredTotal : null,
        high: shareDefined ? agent.high / obsResponding.measuredTotal : null,
      },
      assumptions: [...REPLAY_ASSUMPTIONS],
      unmeasuredInReplay: [...REPLAY_UNMEASURED],
    },
    findings: outcomes,
  };
}
