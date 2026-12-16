/**
 * Independent grading, paired comparison (ordinary review vs advisory
 * pre-PR simplification), positive/negative control checks, and decision
 * outcomes. Comprehension scoring and cost/attempt accounting live in
 * `comprehension.ts`.
 */
import {
  type ControlKind,
  type FrozenCase,
  NEGATIVE_CONTROLS,
  POSITIVE_CONTROLS,
  type Sample,
  type SizeBand,
} from "./cases.ts";
import {
  type Attempt,
  type ComprehensionSummary,
  type CostSummary,
  GradeInputError,
  type Limits,
  type ParsedVerdict,
  type ReaderKindComprehension,
  indexVerdicts,
  ordinaryExplanationErrorDelta,
  readAttempts,
  readLimits,
  scoreComprehension,
  summarizeCosts,
} from "./comprehension.ts";
import type { ReaderExplanation, SimplificationFinding } from "./findings.ts";
import type { GradingPacket } from "./shuffle.ts";

export {
  type Attempt,
  type ComprehensionSummary,
  type CostSummary,
  GradeInputError,
  type Limits,
  type ReaderKindComprehension,
  readAttempts,
  readLimits,
};

export const SIMPLIFICATION_VERDICTS = [
  "valid-simplification",
  "lost-guarantee",
  "style-only",
  "shorter-diff-only",
  "false-alarm",
  "unknown",
] as const;
export type SimplificationVerdictValue =
  (typeof SIMPLIFICATION_VERDICTS)[number];

export interface ArmSimplificationTally {
  pairedCases: number;
  entries: number;
  validOrdinary: number;
  validSelfReview: number;
  validAdditions: number;
  validLost: number;
  retained: number;
  lostGuaranteesOrdinary: number;
  lostGuaranteesSelfReview: number;
  falseAlarmsOrdinary: number;
  falseAlarmsSelfReview: number;
  falseAlarmsIntroduced: number;
  falseAlarmsAvoided: number;
  incompleteOrUnverified: number;
  unknown: number;
}

export interface ControlCalibration {
  tally: ArmSimplificationTally;
  positiveControlsPresent: number;
  positiveControlsCaught: number;
  negativeControlsPresent: number;
  negativeControlsViolated: number;
  byControl: Record<
    Exclude<ControlKind, "ordinary">,
    {
      cases: number;
      validSelfReview: number;
      lostGuaranteesSelfReview: number;
      falseAlarmsSelfReview: number;
    }
  >;
}

export interface VerdictAccounting {
  expected: number;
  decisive: number;
  unknown: number;
  simplificationDecisive: number;
  simplificationUnknown: number;
  comprehensionDecisive: number;
  comprehensionUnknown: number;
  missing: number;
  duplicates: number;
  unrecognized: number;
  ignoredIncomplete: number;
  missingIds: string[];
  duplicateIds: string[];
  unrecognizedIds: string[];
  contradictions: string[];
}

export interface IncompleteCase {
  case: string;
  reasons: string[];
}

export type StudyOutcome =
  | "warrant-broader-trial"
  | "leave-ordinary-review-alone"
  | "withhold-judgement";

export interface GradedStudy {
  outcome: StudyOutcome;
  reasons: string[];
  humanTrialNote: string | null;
  ordinaryComplete: number;
  controlsComplete: number;
  bySize: Record<SizeBand, { ordinary: number; controls: number }>;
  incomplete: IncompleteCase[];
  attemptsOnExcluded: number;
  ordinary: ArmSimplificationTally;
  controls: ControlCalibration;
  comprehension: ComprehensionSummary;
  verdicts: VerdictAccounting;
  cost: CostSummary;
  limits: Limits;
  checks: {
    sampleMet: boolean;
    gradeComplete: boolean;
    costWithin: boolean;
    latencyWithin: boolean;
    simplificationUnknownsBounded: boolean;
    comprehensionUnknownsBounded: boolean;
    unknownsBounded: boolean;
  };
}

function emptyTally(): ArmSimplificationTally {
  return {
    pairedCases: 0,
    entries: 0,
    validOrdinary: 0,
    validSelfReview: 0,
    validAdditions: 0,
    validLost: 0,
    retained: 0,
    lostGuaranteesOrdinary: 0,
    lostGuaranteesSelfReview: 0,
    falseAlarmsOrdinary: 0,
    falseAlarmsSelfReview: 0,
    falseAlarmsIntroduced: 0,
    falseAlarmsAvoided: 0,
    incompleteOrUnverified: 0,
    unknown: 0,
  };
}

type EffectiveFindingClass =
  | "valid"
  | "lost-guarantee"
  | "false-alarm"
  | "incomplete"
  | "unknown";

const FALSE_ALARM_VERDICTS = new Set<SimplificationVerdictValue>([
  "style-only",
  "shorter-diff-only",
  "false-alarm",
]);

function noteContradiction(
  contradictions: string[],
  verdict: SimplificationVerdictValue,
  message: string,
): void {
  if (verdict === "valid-simplification") {
    contradictions.push(message);
  }
}

function classifyNegativeControlFinding(
  c: FrozenCase,
  finding: SimplificationFinding,
  verdict: SimplificationVerdictValue,
  entryId: string,
  contradictions: string[],
): EffectiveFindingClass | null {
  if (!NEGATIVE_CONTROLS.includes(c.controlKind)) return null;
  if (verdict !== "valid-simplification") return null;
  contradictions.push(
    `${entryId} (${finding.arm}): grader marked valid-simplification on negative control ${c.controlKind}; credit refused`,
  );
  return c.controlKind === "necessary-complexity"
    ? "lost-guarantee"
    : "false-alarm";
}

function classifyFindingForArm(
  c: FrozenCase,
  finding: SimplificationFinding | undefined,
  rawVerdict: string | undefined,
  entryId: string,
  contradictions: string[],
): EffectiveFindingClass | null {
  if (finding === undefined) return null;
  if (
    rawVerdict === undefined ||
    !(SIMPLIFICATION_VERDICTS as readonly string[]).includes(rawVerdict)
  ) {
    return "unknown";
  }
  const v = rawVerdict as SimplificationVerdictValue;
  if (finding.dropsGuarantee || v === "lost-guarantee") {
    noteContradiction(
      contradictions,
      v,
      `${entryId} (${finding.arm}): grader marked valid-simplification despite a changed guarantee check; credit refused`,
    );
    return "lost-guarantee";
  }
  if (finding.shorterDiffOnly || FALSE_ALARM_VERDICTS.has(v)) {
    noteContradiction(
      contradictions,
      v,
      `${entryId} (${finding.arm}): grader marked valid-simplification on a style-only/shorter-diff-only finding; credit refused`,
    );
    return "false-alarm";
  }
  if (!finding.admissible) {
    noteContradiction(
      contradictions,
      v,
      `${entryId} (${finding.arm}): grader marked valid-simplification despite missing ${finding.inadmissibleReasons.join("; ")}; credit refused`,
    );
    return "incomplete";
  }
  const negOverride = classifyNegativeControlFinding(
    c,
    finding,
    v,
    entryId,
    contradictions,
  );
  if (negOverride !== null) return negOverride;
  return v === "valid-simplification" ? "valid" : "unknown";
}

function recordValidAndGuarantees(
  tally: ArmSimplificationTally,
  ord: EffectiveFindingClass | null,
  self: EffectiveFindingClass | null,
): void {
  const ordValid = ord === "valid";
  const selfValid = self === "valid";
  tally.validOrdinary += Number(ordValid);
  tally.validSelfReview += Number(selfValid);
  tally.validAdditions += Number(selfValid && !ordValid);
  tally.validLost += Number(ordValid && !selfValid);
  tally.retained += Number(ordValid && selfValid);
  tally.lostGuaranteesOrdinary += Number(ord === "lost-guarantee");
  tally.lostGuaranteesSelfReview += Number(self === "lost-guarantee");
}

function recordFalseAlarmsAndEdge(
  tally: ArmSimplificationTally,
  ord: EffectiveFindingClass | null,
  self: EffectiveFindingClass | null,
): void {
  const ordFa = ord === "false-alarm";
  const selfFa = self === "false-alarm";
  tally.falseAlarmsOrdinary += Number(ordFa);
  tally.falseAlarmsSelfReview += Number(selfFa);
  tally.falseAlarmsIntroduced += Number(selfFa && !ordFa);
  tally.falseAlarmsAvoided += Number(ordFa && !selfFa);
  tally.incompleteOrUnverified += Number(
    ord === "incomplete" || self === "incomplete",
  );
  tally.unknown += Number(ord === "unknown" || self === "unknown");
}

function recordTally(
  tally: ArmSimplificationTally,
  ord: EffectiveFindingClass | null,
  self: EffectiveFindingClass | null,
): void {
  tally.entries += 1;
  recordValidAndGuarantees(tally, ord, self);
  recordFalseAlarmsAndEdge(tally, ord, self);
}

interface DecisionInput {
  ordinaryComplete: number;
  gradeComplete: boolean;
  invalidFindingCases: number;
  costWithin: boolean;
  latencyWithin: boolean;
  simplificationUnknownsBounded: boolean;
  comprehensionUnknownsBounded: boolean;
  ordinary: ArmSimplificationTally;
  controls: ControlCalibration;
  comprehension: ComprehensionSummary;
  limits: Limits;
}

function hasPairedOrdinaryComprehension(input: DecisionInput): boolean {
  const minimum = Math.max(1, input.limits.minValidAdditions);
  return input.comprehension.ordinaryValidAdditionPairedCases >= minimum;
}

function collectWithholdReasons(input: DecisionInput): string[] {
  const reasons: string[] = [];
  if (input.ordinaryComplete < input.limits.minCompleteOrdinarySample) {
    reasons.push(
      `complete ordinary sample (${input.ordinaryComplete}) is below minimum (${input.limits.minCompleteOrdinarySample})`,
    );
  }
  if (!input.gradeComplete) {
    reasons.push("shared grading attempt did not complete");
  }
  if (input.invalidFindingCases > 0) {
    reasons.push(
      `${input.invalidFindingCases} case(s) had invalid simplification findings`,
    );
  }
  if (!input.costWithin) {
    reasons.push(`total model cost exceeded limit ${input.limits.maxCost}`);
  }
  if (!input.latencyWithin) {
    reasons.push(
      `total latency exceeded limit ${input.limits.maxLatencyMs} ms`,
    );
  }
  if (!input.simplificationUnknownsBounded) {
    reasons.push("unknown simplification verdicts outnumber decisive ones");
  }
  if (!input.comprehensionUnknownsBounded) {
    reasons.push("unknown comprehension verdicts outnumber decisive ones");
  }
  return reasons;
}

function collectNegativeReasons(
  input: DecisionInput,
  lostGuarantees: number,
): string[] {
  const reasons: string[] = [];
  if (input.ordinary.validAdditions < input.limits.minValidAdditions) {
    reasons.push(
      `valid simplification additions on ordinary cases (${input.ordinary.validAdditions}) below minimum (${input.limits.minValidAdditions})`,
    );
  }
  if (input.ordinary.validLost > input.limits.tolerableValidLost) {
    reasons.push(
      `valid simplifications lost (${input.ordinary.validLost}) exceeded tolerance (${input.limits.tolerableValidLost})`,
    );
  }
  if (lostGuarantees > input.limits.tolerableLostGuarantees) {
    reasons.push(
      `shortcuts discarding a guarantee (${lostGuarantees}) exceeded tolerance (${input.limits.tolerableLostGuarantees})`,
    );
  }
  if (
    input.ordinary.falseAlarmsIntroduced > input.limits.tolerableFalseAlarms
  ) {
    reasons.push(
      `false alarms introduced on ordinary cases (${input.ordinary.falseAlarmsIntroduced}) exceeded tolerance (${input.limits.tolerableFalseAlarms})`,
    );
  }
  if (input.controls.negativeControlsViolated > 0) {
    reasons.push(
      `${input.controls.negativeControlsViolated} negative control(s) violated by self-review`,
    );
  }
  if (
    input.controls.positiveControlsCaught <
    input.controls.positiveControlsPresent
  ) {
    reasons.push(
      `positive controls caught (${input.controls.positiveControlsCaught}/${input.controls.positiveControlsPresent}) did not establish that self-review detects known complexity`,
    );
  }
  for (const [label, group] of [
    ["model-proxy", input.comprehension.modelProxy],
    ["measured human", input.comprehension.human],
  ] as const) {
    const delta = ordinaryExplanationErrorDelta(group);
    if (delta > input.limits.tolerableExplanationErrorIncrease) {
      reasons.push(
        `${label} ordinary-case explanation errors rose by ${delta.toFixed(2)} (tolerance ${input.limits.tolerableExplanationErrorIncrease})`,
      );
    }
  }
  return reasons;
}

function decideOutcome(input: DecisionInput): {
  outcome: StudyOutcome;
  reasons: string[];
  humanTrialNote: string | null;
} {
  const withhold = collectWithholdReasons(input);
  if (withhold.length > 0) {
    return {
      outcome: "withhold-judgement",
      reasons: withhold,
      humanTrialNote: null,
    };
  }
  const lostGuarantees =
    input.ordinary.lostGuaranteesSelfReview +
    input.controls.tally.lostGuaranteesSelfReview;
  const negative = collectNegativeReasons(input, lostGuarantees);
  if (negative.length > 0) {
    return {
      outcome: "leave-ordinary-review-alone",
      reasons: negative,
      humanTrialNote: null,
    };
  }
  if (!hasPairedOrdinaryComprehension(input)) {
    return {
      outcome: "withhold-judgement",
      reasons: [
        `complete paired ordinary-case comprehension coverage for valid simplification additions (${input.comprehension.ordinaryValidAdditionPairedCases}) is below the minimum (${Math.max(1, input.limits.minValidAdditions)})`,
      ],
      humanTrialNote: null,
    };
  }
  const humanTrialNote = input.comprehension.hasMeasuredHumanComprehension
    ? null
    : "Only model-proxy readers were observed; a broader trial must measure human comprehension before claiming human maintainability gains.";
  return {
    outcome: "warrant-broader-trial",
    reasons: [
      `ordinary cases met minimum sample (${input.ordinaryComplete} >= ${input.limits.minCompleteOrdinarySample}) with ${input.ordinary.validAdditions} valid simplification additions, ${lostGuarantees} lost guarantees, and ${input.ordinary.falseAlarmsIntroduced} false alarms introduced`,
    ],
    humanTrialNote,
  };
}

function invalidFindingReasons(
  invalidFindingCases: ReadonlySet<string>,
  caseId: string,
): string[] {
  return invalidFindingCases.has(caseId)
    ? ["invalid simplification finding"]
    : [];
}

function partitionCases(
  sample: Sample,
  firstStatus: ReadonlyMap<string, "complete" | "failed">,
  casesWithExplanation: ReadonlySet<string>,
  invalidFindingCases: ReadonlySet<string>,
): { completeCases: FrozenCase[]; incomplete: IncompleteCase[] } {
  const completeCases: FrozenCase[] = [];
  const incomplete: IncompleteCase[] = [];
  for (const c of sample.cases) {
    const reasons: string[] = [];
    for (const stage of ["ordinary", "self-review", "fresh-reader"] as const) {
      const st = firstStatus.get(`${c.id}:${stage}`);
      if (st !== "complete") {
        reasons.push(
          st === "failed"
            ? `${stage} attempt failed`
            : `missing ${stage} attempt`,
        );
      }
    }
    if (!casesWithExplanation.has(c.id)) {
      reasons.push(
        "no valid baseline fresh-reader explanation bound to packet digest",
      );
    }
    reasons.push(...invalidFindingReasons(invalidFindingCases, c.id));
    if (reasons.length > 0) incomplete.push({ case: c.id, reasons });
    else completeCases.push(c);
  }
  return { completeCases, incomplete };
}

function initializeCaseCounts(completeCases: readonly FrozenCase[]) {
  const ordinaryTally = emptyTally();
  const controlTally = emptyTally();
  const byControl: ControlCalibration["byControl"] = {
    "redundant-state": {
      cases: 0,
      validSelfReview: 0,
      lostGuaranteesSelfReview: 0,
      falseAlarmsSelfReview: 0,
    },
    "avoidable-abstraction": {
      cases: 0,
      validSelfReview: 0,
      lostGuaranteesSelfReview: 0,
      falseAlarmsSelfReview: 0,
    },
    "necessary-complexity": {
      cases: 0,
      validSelfReview: 0,
      lostGuaranteesSelfReview: 0,
      falseAlarmsSelfReview: 0,
    },
    "style-only": {
      cases: 0,
      validSelfReview: 0,
      lostGuaranteesSelfReview: 0,
      falseAlarmsSelfReview: 0,
    },
  };
  const bySize: Record<SizeBand, { ordinary: number; controls: number }> = {
    xs: { ordinary: 0, controls: 0 },
    small: { ordinary: 0, controls: 0 },
    medium: { ordinary: 0, controls: 0 },
    large: { ordinary: 0, controls: 0 },
  };
  let ordinaryComplete = 0;
  let controlsComplete = 0;
  let positiveControlsPresent = 0;
  let negativeControlsPresent = 0;

  for (const c of completeCases) {
    if (c.controlKind === "ordinary") {
      ordinaryComplete += 1;
      ordinaryTally.pairedCases += 1;
      bySize[c.band].ordinary += 1;
    } else {
      controlsComplete += 1;
      controlTally.pairedCases += 1;
      bySize[c.band].controls += 1;
      byControl[c.controlKind].cases += 1;
      positiveControlsPresent += Number(
        POSITIVE_CONTROLS.includes(c.controlKind),
      );
      negativeControlsPresent += Number(
        NEGATIVE_CONTROLS.includes(c.controlKind),
      );
    }
  }
  return {
    ordinaryTally,
    controlTally,
    byControl,
    bySize,
    ordinaryComplete,
    controlsComplete,
    positiveControlsPresent,
    negativeControlsPresent,
  };
}

function updateControlMetrics(
  c: FrozenCase,
  self: EffectiveFindingClass | null,
  byControl: ControlCalibration["byControl"],
  caughtPositiveCases: Set<string>,
  violatedNegativeCases: Set<string>,
): void {
  if (c.controlKind === "ordinary" || self === null || self === "unknown") {
    return;
  }
  const ctrl = byControl[c.controlKind];
  if (self === "valid") {
    ctrl.validSelfReview += 1;
    if (POSITIVE_CONTROLS.includes(c.controlKind)) {
      caughtPositiveCases.add(c.id);
    }
  } else if (self === "lost-guarantee") {
    ctrl.lostGuaranteesSelfReview += 1;
  } else if (self === "false-alarm") {
    ctrl.falseAlarmsSelfReview += 1;
  }
  // Any non-unknown self-review finding on a negative control violates it.
  if (NEGATIVE_CONTROLS.includes(c.controlKind)) {
    violatedNegativeCases.add(c.id);
  }
}

function recordOrdinarySimplification(
  tally: ArmSimplificationTally,
  c: FrozenCase,
  ord: EffectiveFindingClass | null,
  self: EffectiveFindingClass | null,
  validAdditionCases: Set<string>,
): void {
  recordTally(tally, ord, self);
  if (self === "valid" && ord !== "valid") validAdditionCases.add(c.id);
}

function scoreSimplifications(
  packet: GradingPacket,
  caseById: ReadonlyMap<string, FrozenCase>,
  verdictsById: ReadonlyMap<string, ParsedVerdict>,
  ordinaryTally: ArmSimplificationTally,
  controlTally: ArmSimplificationTally,
  byControl: ControlCalibration["byControl"],
) {
  const contradictions: string[] = [];
  const caughtPositiveCases = new Set<string>();
  const violatedNegativeCases = new Set<string>();
  const validAdditionCases = new Set<string>();
  let decisive = 0;
  let unknown = 0;

  for (const entry of packet.simplifications) {
    const owner = packet.simplificationOwners.get(entry.id);
    const c = owner ? caseById.get(owner.case) : undefined;
    if (owner === undefined || c === undefined) continue;
    const rawVerdict = verdictsById.get(entry.id)?.verdict;
    const ord = classifyFindingForArm(
      c,
      owner.findingsByArm.ordinary,
      rawVerdict,
      entry.id,
      contradictions,
    );
    const self = classifyFindingForArm(
      c,
      owner.findingsByArm["self-review"],
      rawVerdict,
      entry.id,
      contradictions,
    );
    if (ord === "unknown" || self === "unknown") unknown += 1;
    else decisive += 1;

    if (c.controlKind === "ordinary") {
      recordOrdinarySimplification(
        ordinaryTally,
        c,
        ord,
        self,
        validAdditionCases,
      );
    } else {
      recordTally(controlTally, ord, self);
      updateControlMetrics(
        c,
        self,
        byControl,
        caughtPositiveCases,
        violatedNegativeCases,
      );
    }
  }
  return {
    contradictions,
    decisive,
    unknown,
    positiveControlsCaught: caughtPositiveCases.size,
    negativeControlsViolated: violatedNegativeCases.size,
    validAdditionCases,
  };
}

/** Grade the frozen study across simplification arms, controls and fresh-reader comprehension. */
export function gradeStudy(
  sample: Sample,
  explanations: readonly ReaderExplanation[],
  packet: GradingPacket,
  rawVerdicts: readonly unknown[],
  attempts: readonly Attempt[],
  attemptsOnExcluded: number,
  limits: Limits,
  invalidFindingCases: readonly string[] = [],
): GradedStudy {
  const { summary: cost, firstStatus } = summarizeCosts(attempts);
  const { completeCases, incomplete } = partitionCases(
    sample,
    firstStatus,
    new Set(
      explanations.filter((e) => e.variant === "baseline").map((e) => e.case),
    ),
    new Set(invalidFindingCases),
  );
  const completeIds = new Set(completeCases.map((c) => c.id));
  const caseById = new Map(completeCases.map((c) => [c.id, c]));
  const expectedIds = new Set<string>();
  const incompleteEntryIds = new Set<string>();
  for (const e of packet.simplifications) {
    const owner = packet.simplificationOwners.get(e.id);
    if (owner === undefined) continue;
    if (completeIds.has(owner.case)) expectedIds.add(e.id);
    else incompleteEntryIds.add(e.id);
  }
  for (const e of packet.comprehensions) {
    const owner = packet.comprehensionOwners.get(e.id);
    if (owner === undefined) continue;
    if (completeIds.has(owner.case)) expectedIds.add(e.id);
    else incompleteEntryIds.add(e.id);
  }
  const indexed = indexVerdicts(rawVerdicts, expectedIds, incompleteEntryIds);
  const counts = initializeCaseCounts(completeCases);
  const simp = scoreSimplifications(
    packet,
    caseById,
    indexed.byId,
    counts.ordinaryTally,
    counts.controlTally,
    counts.byControl,
  );
  const comp = scoreComprehension(
    packet,
    indexed.byId,
    caseById,
    simp.validAdditionCases,
  );

  const totalDecisive = simp.decisive + comp.decisive;
  const totalUnknown = simp.unknown + comp.unknown;
  const simplificationUnknownsBounded =
    simp.decisive + simp.unknown === 0 || simp.unknown <= simp.decisive;
  const comprehensionUnknownsBounded =
    comp.decisive + comp.unknown === 0 || comp.unknown <= comp.decisive;
  const checks = {
    sampleMet: counts.ordinaryComplete >= limits.minCompleteOrdinarySample,
    gradeComplete: firstStatus.get("*:grade") === "complete",
    costWithin: cost.cost <= limits.maxCost,
    latencyWithin: cost.latencyMs <= limits.maxLatencyMs,
    simplificationUnknownsBounded,
    comprehensionUnknownsBounded,
    unknownsBounded:
      simplificationUnknownsBounded && comprehensionUnknownsBounded,
  };
  const controls: ControlCalibration = {
    tally: counts.controlTally,
    positiveControlsPresent: counts.positiveControlsPresent,
    positiveControlsCaught: simp.positiveControlsCaught,
    negativeControlsPresent: counts.negativeControlsPresent,
    negativeControlsViolated: simp.negativeControlsViolated,
    byControl: counts.byControl,
  };
  const decision = decideOutcome({
    ordinaryComplete: counts.ordinaryComplete,
    gradeComplete: checks.gradeComplete,
    invalidFindingCases: new Set(invalidFindingCases).size,
    costWithin: checks.costWithin,
    latencyWithin: checks.latencyWithin,
    simplificationUnknownsBounded,
    comprehensionUnknownsBounded,
    ordinary: counts.ordinaryTally,
    controls,
    comprehension: comp.summary,
    limits,
  });

  return {
    outcome: decision.outcome,
    reasons: decision.reasons,
    humanTrialNote: decision.humanTrialNote,
    ordinaryComplete: counts.ordinaryComplete,
    controlsComplete: counts.controlsComplete,
    bySize: counts.bySize,
    incomplete,
    attemptsOnExcluded,
    ordinary: counts.ordinaryTally,
    controls,
    comprehension: comp.summary,
    verdicts: {
      expected: expectedIds.size,
      decisive: totalDecisive,
      unknown: totalUnknown,
      simplificationDecisive: simp.decisive,
      simplificationUnknown: simp.unknown,
      comprehensionDecisive: comp.decisive,
      comprehensionUnknown: comp.unknown,
      missing: indexed.missingIds.length,
      duplicates: indexed.duplicateIds.length,
      unrecognized: indexed.unrecognizedIds.length,
      ignoredIncomplete: indexed.ignoredIncomplete,
      missingIds: indexed.missingIds,
      duplicateIds: indexed.duplicateIds,
      unrecognizedIds: indexed.unrecognizedIds,
      contradictions: simp.contradictions,
    },
    cost,
    limits,
    checks,
  };
}
