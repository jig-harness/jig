/**
 * Grade the shuffled packet and compare the two review arms. An independent
 * grader's verdicts map back to the arms only after grading; a missing or
 * duplicate verdict is unknown, never a pass. Counts compare confirmed
 * additions with valid findings lost (misses), false alarms introduced and
 * avoided, and unknowns per arm, with known examples kept apart from
 * ordinary cases. Sample size is reported by change size, and latency and
 * cost against the predeclared limits, including failed attempts.
 */
import type { FrozenAccount } from "./accounts.ts";
import type { Case, Sample } from "./cases.ts";
import {
  type Arm,
  CLAIM_CLASSES,
  type Claim,
  type ClaimClass,
  MATERIAL_CLASSES,
} from "./claims.ts";
import type { ClaimOwner, GradingPacket } from "./shuffle.ts";

export const STAGES = [
  "blind",
  "ordinary",
  "account",
  "compare",
  "grade",
] as const;

export type Stage = (typeof STAGES)[number];

export const VERDICTS = ["confirmed", "refuted", "unknown"] as const;

export type Verdict = (typeof VERDICTS)[number];

export const SIZE_BANDS = ["xs", "small", "medium", "large"] as const;

export type SizeBand = (typeof SIZE_BANDS)[number];

export interface Attempt {
  /** The matched case, or `null` for the shared grader packet. */
  case: string | null;
  stage: Stage;
  status: "complete" | "failed";
  latencyMs: number;
  cost: number;
}

export interface Limits {
  minCompleteSample: number;
  maxCost: number;
  maxLatencyMs: number;
  tolerableFalseAlarms: number;
  tolerableValidLost: number;
  minConfirmedAdditions: number;
}

export class GradeError extends Error {
  override name = "GradeError";
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function isStage(value: unknown): value is Stage {
  return (
    typeof value === "string" && (STAGES as readonly string[]).includes(value)
  );
}

function isVerdict(value: unknown): value is Verdict {
  return (
    typeof value === "string" && (VERDICTS as readonly string[]).includes(value)
  );
}

function amount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function whole(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

/** Read the study's predeclared limits. */
export function readLimits(raw: unknown): Limits {
  const item = record(raw);
  const minCompleteSample = whole(item.minCompleteSample);
  const maxCost = amount(item.maxCost);
  const maxLatencyMs = amount(item.maxLatencyMs);
  const tolerableFalseAlarms = whole(item.tolerableFalseAlarms);
  const tolerableValidLost = whole(item.tolerableValidLost);
  const minConfirmedAdditions = whole(item.minConfirmedAdditions);
  if (
    minCompleteSample === null ||
    maxCost === null ||
    maxLatencyMs === null ||
    tolerableFalseAlarms === null ||
    tolerableValidLost === null ||
    minConfirmedAdditions === null
  ) {
    throw new GradeError(
      "the limits need minCompleteSample, maxCost, maxLatencyMs, tolerableFalseAlarms, tolerableValidLost and minConfirmedAdditions (non-negative numbers, whole for the counts)",
    );
  }
  return {
    minCompleteSample,
    maxCost,
    maxLatencyMs,
    tolerableFalseAlarms,
    tolerableValidLost,
    minConfirmedAdditions,
  };
}

/** Change size in lines as a band: xs up to 10, small to 50, medium to 200, then large. */
export function sizeBand(lines: number): SizeBand {
  if (lines <= 10) return "xs";
  if (lines <= 50) return "small";
  if (lines <= 200) return "medium";
  return "large";
}

/**
 * Read attempts from parsed JSON lines. The first attempt per case and stage
 * settles completeness; every attempt, retries and failed ones included,
 * counts toward latency and cost.
 */
export function readAttempts(
  raws: readonly unknown[],
  cases: ReadonlyMap<string, Case>,
  excluded: ReadonlySet<string>,
): Attempt[] {
  const attempts: Attempt[] = [];
  raws.forEach((raw, index) => {
    const item = record(raw);
    const where = `attempt line ${index + 1}`;
    if (!isStage(item.stage)) {
      throw new GradeError(`${where}: the attempt names no known stage`);
    }
    if (item.status !== "complete" && item.status !== "failed") {
      throw new GradeError(
        `${where}: the attempt status must be complete or failed`,
      );
    }
    const latencyMs = amount(item.latencyMs);
    const cost = amount(item.cost);
    if (latencyMs === null || cost === null) {
      throw new GradeError(
        `${where}: the attempt needs a non-negative latencyMs and cost`,
      );
    }
    const caseId = typeof item.case === "string" ? item.case : null;
    if (item.stage === "grade") {
      if (caseId !== null && caseId !== "*") {
        throw new GradeError(
          `${where}: the grader stage shares one packet and names no case`,
        );
      }
      attempts.push({
        case: null,
        stage: "grade",
        status: item.status,
        latencyMs,
        cost,
      });
      return;
    }
    if (caseId === null || caseId === "") {
      throw new GradeError(`${where}: the attempt has no case`);
    }
    if (!cases.has(caseId) && !excluded.has(caseId)) {
      throw new GradeError(
        `${where}: the attempt names no case in the frozen sample`,
      );
    }
    attempts.push({
      case: caseId,
      stage: item.stage,
      status: item.status,
      latencyMs,
      cost,
    });
  });
  return attempts;
}

/** One entry's settled verdict with the evidence the grader supplied for it. */
export interface VerdictRecord {
  id: string;
  verdict: Verdict;
  evidence: string[];
}

export interface Verdicts {
  verdicts: Map<string, Verdict>;
  /** Supporting evidence by entry, from every verdict line that named it. */
  evidence: Map<string, string[]>;
  missing: string[];
  duplicates: string[];
}

/**
 * Read the grader's verdicts against the shuffled packet. An unrecognized
 * reference or malformed verdict throws; a missing verdict is unknown, and a
 * repeated verdict is unknown and reported so each claim is graded once.
 */
export function readVerdicts(
  raws: readonly unknown[],
  packet: GradingPacket,
): Verdicts {
  const known = new Set(packet.entries.map((entry) => entry.id));
  const seen = new Map<string, Verdict>();
  const duplicates = new Set<string>();
  const supplied = new Map<string, string[]>();
  raws.forEach((raw, index) => {
    const item = record(raw);
    const id = typeof item.id === "string" ? item.id : "";
    const where = id !== "" ? id : `verdict line ${index + 1}`;
    if (!known.has(id)) {
      throw new GradeError(
        `${where}: the verdict names no claim in the grading packet`,
      );
    }
    if (!isVerdict(item.verdict)) {
      throw new GradeError(
        `${where}: the verdict must be confirmed, refuted or unknown`,
      );
    }
    const evidence = Array.isArray(item.evidence)
      ? item.evidence.filter(
          (entry): entry is string =>
            typeof entry === "string" && entry.trim() !== "",
        )
      : [];
    if (item.verdict !== "unknown" && evidence.length === 0) {
      throw new GradeError(
        `${where}: a ${item.verdict} verdict records supporting evidence`,
      );
    }
    supplied.set(id, [...(supplied.get(id) ?? []), ...evidence]);
    if (seen.has(id)) duplicates.add(id);
    else seen.set(id, item.verdict);
  });
  const verdicts = new Map<string, Verdict>();
  const missing: string[] = [];
  for (const entry of packet.entries) {
    if (duplicates.has(entry.id)) {
      verdicts.set(entry.id, "unknown");
      continue;
    }
    const verdict = seen.get(entry.id);
    if (verdict === undefined) {
      missing.push(entry.id);
      verdicts.set(entry.id, "unknown");
    } else {
      verdicts.set(entry.id, verdict);
    }
  }
  return {
    verdicts,
    evidence: supplied,
    missing,
    duplicates: [...duplicates],
  };
}

interface ArmCounts {
  claims: number;
  confirmed: number;
  refuted: number;
  unknown: number;
}

interface ClassCounts {
  ordinary: ArmCounts;
  account: ArmCounts;
  confirmedAdditions: number;
}

/** The paired counts over the material classes alone, which the outcome reads. */
export interface MaterialCounts {
  confirmedAdditions: number;
  misses: number;
  falseAlarmsIntroduced: number;
}

export interface Tally {
  pairedCases: number;
  claims: number;
  confirmedOrdinary: number;
  confirmedAccount: number;
  refutedOrdinary: number;
  refutedAccount: number;
  unknownOrdinary: number;
  unknownAccount: number;
  confirmedAdditions: number;
  misses: number;
  falseAlarmsIntroduced: number;
  falseAlarmsAvoided: number;
  retained: number;
  unknown: number;
  entriesConfirmed: number;
  entriesRefuted: number;
  entriesUnknown: number;
  material: MaterialCounts;
  byClass: Record<ClaimClass, ClassCounts>;
}

function emptyArmCounts(): ArmCounts {
  return { claims: 0, confirmed: 0, refuted: 0, unknown: 0 };
}

function emptyTally(): Tally {
  return {
    pairedCases: 0,
    claims: 0,
    confirmedOrdinary: 0,
    confirmedAccount: 0,
    refutedOrdinary: 0,
    refutedAccount: 0,
    unknownOrdinary: 0,
    unknownAccount: 0,
    confirmedAdditions: 0,
    misses: 0,
    falseAlarmsIntroduced: 0,
    falseAlarmsAvoided: 0,
    retained: 0,
    unknown: 0,
    entriesConfirmed: 0,
    entriesRefuted: 0,
    entriesUnknown: 0,
    material: { confirmedAdditions: 0, misses: 0, falseAlarmsIntroduced: 0 },
    byClass: Object.fromEntries(
      CLAIM_CLASSES.map((claimClass) => [
        claimClass,
        {
          ordinary: emptyArmCounts(),
          account: emptyArmCounts(),
          confirmedAdditions: 0,
        },
      ]),
    ) as Record<ClaimClass, ClassCounts>,
  };
}

interface ArmState {
  verdict: Verdict;
  class: ClaimClass;
}

function addArm(counts: ArmCounts, verdict: Verdict): void {
  counts.claims += 1;
  if (verdict === "confirmed") counts.confirmed += 1;
  else if (verdict === "refuted") counts.refuted += 1;
  else counts.unknown += 1;
}

function addArmIf(
  tally: Tally,
  claimClass: ClaimClass,
  arm: Arm,
  state: ArmState | undefined,
): void {
  if (state === undefined) return;
  addArm(tally.byClass[claimClass][arm], state.verdict);
  tally.claims += 1;
}

function countArmVerdict(
  tally: Tally,
  verdict: Verdict | undefined,
  ordinary: boolean,
): void {
  if (verdict === "confirmed") {
    if (ordinary) tally.confirmedOrdinary += 1;
    else tally.confirmedAccount += 1;
  } else if (verdict === "refuted") {
    if (ordinary) tally.refutedOrdinary += 1;
    else tally.refutedAccount += 1;
  } else if (verdict === "unknown") {
    if (ordinary) tally.unknownOrdinary += 1;
    else tally.unknownAccount += 1;
  }
}

function countAdditions(
  tally: Tally,
  claimClass: ClaimClass,
  ordinary: Verdict | undefined,
  account: Verdict | undefined,
): void {
  const material = MATERIAL_CLASSES.has(claimClass);
  if (account === "confirmed" && ordinary !== "confirmed") {
    tally.confirmedAdditions += 1;
    tally.byClass[claimClass].confirmedAdditions += 1;
    if (material) tally.material.confirmedAdditions += 1;
  }
  if (ordinary === "confirmed" && account !== "confirmed") {
    tally.misses += 1;
    if (material) tally.material.misses += 1;
  }
}

function countOtherPairs(
  tally: Tally,
  claimClass: ClaimClass,
  ordinary: Verdict | undefined,
  account: Verdict | undefined,
): void {
  if (account === "refuted" && ordinary !== "refuted") {
    tally.falseAlarmsIntroduced += 1;
    if (MATERIAL_CLASSES.has(claimClass)) {
      tally.material.falseAlarmsIntroduced += 1;
    }
  }
  if (ordinary === "refuted" && account !== "refuted") {
    tally.falseAlarmsAvoided += 1;
  }
  if (ordinary === "confirmed" && account === "confirmed") tally.retained += 1;
  if (ordinary === "unknown" || account === "unknown") tally.unknown += 1;
}

function tallyArms(tally: Tally, arms: ReadonlyMap<Arm, ArmState>): void {
  const ordinary = arms.get("ordinary");
  const account = arms.get("account");
  const claimClass = (account ?? ordinary)?.class;
  if (claimClass === undefined) return;
  addArmIf(tally, claimClass, "ordinary", ordinary);
  addArmIf(tally, claimClass, "account", account);
  const ordinaryVerdict = ordinary?.verdict;
  const accountVerdict = account?.verdict;
  const decision = accountVerdict ?? ordinaryVerdict;
  if (decision === "confirmed") tally.entriesConfirmed += 1;
  else if (decision === "refuted") tally.entriesRefuted += 1;
  else tally.entriesUnknown += 1;
  countArmVerdict(tally, ordinaryVerdict, true);
  countArmVerdict(tally, accountVerdict, false);
  countAdditions(tally, claimClass, ordinaryVerdict, accountVerdict);
  countOtherPairs(tally, claimClass, ordinaryVerdict, accountVerdict);
}

function tallyFor(
  complete: readonly Case[],
  perCase: ReadonlyMap<string, Map<string, ReadonlyMap<Arm, ArmState>>>,
  filter: (c: Case) => boolean,
): Tally {
  const tally = emptyTally();
  for (const c of complete) {
    if (!filter(c)) continue;
    const keys = perCase.get(c.id);
    tally.pairedCases += 1;
    if (keys === undefined) continue;
    for (const arms of keys.values()) tallyArms(tally, arms);
  }
  return tally;
}

interface StageTotals {
  attempts: number;
  failed: number;
  latencyMs: number;
  cost: number;
}

export interface Grading {
  ordinary: Tally;
  known: Tally;
  claimsIgnored: number;
  verdicts: {
    entries: number;
    missing: number;
    duplicates: number;
    missingIds: string[];
    duplicateIds: string[];
    confirmed: number;
    refuted: number;
    unknown: number;
    records: VerdictRecord[];
  };
}

export interface CostTotals {
  attempts: number;
  failed: number;
  retries: number;
  latencyMs: number;
  cost: number;
  gradingLatencyMs: number;
  byStage: Record<Stage, StageTotals>;
}

export interface IncompleteCase {
  case: string;
  reasons: string[];
}

export interface StudySize {
  frozen: number;
  complete: number;
  ordinaryComplete: number;
  knownComplete: number;
  bySize: Record<SizeBand, { ordinary: number; known: number }>;
  incomplete: IncompleteCase[];
  excluded: number;
  attemptsOnExcluded: number;
}

export interface LimitsCheck {
  costWithin: boolean;
  latencyWithin: boolean;
  sampleMet: boolean;
  limits: Limits;
}

export interface Outcome {
  outcome: "act" | "leave-alone" | "withhold";
  reasons: string[];
}

export interface Graded {
  grading: Grading;
  size: StudySize;
  cost: CostTotals;
  checks: LimitsCheck;
  outcome: Outcome;
}

const CASE_STAGES: readonly Stage[] = [
  "blind",
  "ordinary",
  "account",
  "compare",
];

function stageKey(caseId: string | null, stage: Stage): string {
  return `${caseId ?? "*"}\0${stage}`;
}

function emptyStageTotals(): StageTotals {
  return { attempts: 0, failed: 0, latencyMs: 0, cost: 0 };
}

function emptyByStage(): Record<Stage, StageTotals> {
  return {
    blind: emptyStageTotals(),
    ordinary: emptyStageTotals(),
    account: emptyStageTotals(),
    compare: emptyStageTotals(),
    grade: emptyStageTotals(),
  };
}

type CaseArms = Map<string, Map<Arm, ArmState>>;
type CaseStates = Map<string, CaseArms>;

function addOwnerState(
  perCase: CaseStates,
  owner: ClaimOwner,
  decision: Verdict,
): void {
  const key = `${owner.case}|${owner.class}|${owner.normalized}`;
  let keys = perCase.get(owner.case);
  if (keys === undefined) {
    keys = new Map<string, Map<Arm, ArmState>>();
    perCase.set(owner.case, keys);
  }
  let arms = keys.get(key);
  if (arms === undefined) {
    arms = new Map<Arm, ArmState>();
    keys.set(key, arms);
  }
  arms.set(owner.arm, { verdict: decision, class: owner.class });
}

function perCaseStates(packet: GradingPacket, verdict: Verdicts): CaseStates {
  const perCase: CaseStates = new Map();
  for (const entry of packet.entries) {
    const owners = packet.owners.get(entry.id) ?? [];
    const decision = verdict.verdicts.get(entry.id) ?? "unknown";
    for (const owner of owners) addOwnerState(perCase, owner, decision);
  }
  return perCase;
}

interface Completion {
  complete: Case[];
  incomplete: IncompleteCase[];
  gradeAttempt: Attempt | undefined;
  gradingComplete: boolean;
}

function firstAttempts(attempts: readonly Attempt[]): Map<string, Attempt> {
  const first = new Map<string, Attempt>();
  for (const attempt of attempts) {
    const key = stageKey(attempt.case, attempt.stage);
    if (!first.has(key)) first.set(key, attempt);
  }
  return first;
}

function caseReasons(
  c: Case,
  accounts: ReadonlyMap<string, FrozenAccount>,
  first: ReadonlyMap<string, Attempt>,
): string[] {
  const reasons: string[] = [];
  if (!accounts.has(c.id)) reasons.push("no frozen independent account");
  for (const stage of CASE_STAGES) {
    const attempt = first.get(stageKey(c.id, stage));
    if (attempt === undefined) reasons.push(`no ${stage} attempt`);
    else if (attempt.status === "failed") {
      reasons.push(`the ${stage} attempt failed`);
    }
  }
  return reasons;
}

function completeCases(
  sample: Sample,
  accounts: ReadonlyMap<string, FrozenAccount>,
  first: ReadonlyMap<string, Attempt>,
): Completion {
  const complete: Case[] = [];
  const incomplete: IncompleteCase[] = [];
  for (const c of sample.cases) {
    const reasons = caseReasons(c, accounts, first);
    if (reasons.length === 0) complete.push(c);
    else incomplete.push({ case: c.id, reasons });
  }
  const gradeAttempt = first.get(stageKey(null, "grade"));
  return {
    complete,
    incomplete,
    gradeAttempt,
    gradingComplete: gradeAttempt?.status === "complete",
  };
}

function verdictCountsOf(
  verdict: Verdicts,
  packet: GradingPacket,
): Grading["verdicts"] {
  const counts = {
    entries: packet.entries.length,
    missing: verdict.missing.length,
    duplicates: verdict.duplicates.length,
    missingIds: [...verdict.missing],
    duplicateIds: [...verdict.duplicates],
    confirmed: 0,
    refuted: 0,
    unknown: 0,
    records: packet.entries.map((entry) => ({
      id: entry.id,
      verdict: verdict.verdicts.get(entry.id) ?? "unknown",
      evidence: verdict.evidence.get(entry.id) ?? [],
    })),
  };
  for (const decision of verdict.verdicts.values()) {
    if (decision === "confirmed") counts.confirmed += 1;
    else if (decision === "refuted") counts.refuted += 1;
    else counts.unknown += 1;
  }
  return counts;
}

function emptyBySize(): Record<SizeBand, { ordinary: number; known: number }> {
  return {
    xs: { ordinary: 0, known: 0 },
    small: { ordinary: 0, known: 0 },
    medium: { ordinary: 0, known: 0 },
    large: { ordinary: 0, known: 0 },
  };
}

function sizeOf(
  completion: Completion,
  sample: Sample,
  attempts: readonly Attempt[],
): StudySize {
  const bySize = emptyBySize();
  let ordinaryComplete = 0;
  let knownComplete = 0;
  for (const c of completion.complete) {
    const band = bySize[sizeBand(c.size)];
    if (c.known) {
      knownComplete += 1;
      band.known += 1;
    } else {
      ordinaryComplete += 1;
      band.ordinary += 1;
    }
  }
  const excludedIds = new Set(sample.missing.map((entry) => entry.case));
  const attemptsOnExcluded = attempts.filter(
    (attempt) => attempt.case !== null && excludedIds.has(attempt.case),
  ).length;
  return {
    frozen: sample.cases.length,
    complete: completion.complete.length,
    ordinaryComplete,
    knownComplete,
    bySize,
    incomplete: completion.incomplete,
    excluded: sample.counts.excluded,
    attemptsOnExcluded,
  };
}

function addAttemptCost(
  cost: CostTotals,
  attempt: Attempt,
  seen: Set<string>,
): void {
  const key = stageKey(attempt.case, attempt.stage);
  if (seen.has(key)) cost.retries += 1;
  else seen.add(key);
  const failed = attempt.status === "failed";
  if (failed) cost.failed += 1;
  cost.latencyMs += attempt.latencyMs;
  cost.cost += attempt.cost;
  const stage = cost.byStage[attempt.stage];
  stage.attempts += 1;
  if (failed) stage.failed += 1;
  stage.latencyMs += attempt.latencyMs;
  stage.cost += attempt.cost;
  if (attempt.stage === "grade") cost.gradingLatencyMs += attempt.latencyMs;
}

function costOf(attempts: readonly Attempt[]): CostTotals {
  const cost: CostTotals = {
    attempts: attempts.length,
    failed: 0,
    retries: 0,
    latencyMs: 0,
    cost: 0,
    gradingLatencyMs: 0,
    byStage: emptyByStage(),
  };
  const seen = new Set<string>();
  for (const attempt of attempts) addAttemptCost(cost, attempt, seen);
  return cost;
}

function checksOf(
  cost: CostTotals,
  ordinaryComplete: number,
  limits: Limits,
): LimitsCheck {
  return {
    costWithin: cost.cost <= limits.maxCost,
    latencyWithin: cost.latencyMs <= limits.maxLatencyMs,
    sampleMet: ordinaryComplete >= limits.minCompleteSample,
    limits,
  };
}

function baseReasons(
  checks: LimitsCheck,
  ordinaryComplete: number,
  completion: Completion,
  cost: CostTotals,
): string[] {
  const reasons: string[] = [];
  if (!checks.sampleMet) {
    reasons.push(
      `the complete sample of ordinary cases is below the minimum (${ordinaryComplete} < ${checks.limits.minCompleteSample})`,
    );
  }
  if (!completion.gradingComplete) {
    reasons.push(
      completion.gradeAttempt === undefined
        ? "the grading attempt is missing"
        : "the first grading attempt failed",
    );
  }
  if (!checks.costWithin) {
    reasons.push(
      `cost exceeds the predeclared limit (${cost.cost.toFixed(4)} > ${checks.limits.maxCost})`,
    );
  }
  if (!checks.latencyWithin) {
    reasons.push(
      `latency exceeds the predeclared limit (${cost.latencyMs} ms > ${checks.limits.maxLatencyMs} ms)`,
    );
  }
  return reasons;
}

function unknownReason(ordinary: Tally): string | null {
  const decisive = ordinary.entriesConfirmed + ordinary.entriesRefuted;
  if (ordinary.entriesUnknown > decisive) {
    return `unknown verdicts outnumber the decisive verdicts (${ordinary.entriesUnknown} unknowns against ${decisive} decisive)`;
  }
  return null;
}

function actOrLeave(ordinary: Tally, limits: Limits): Outcome {
  const { confirmedAdditions, misses, falseAlarmsIntroduced } =
    ordinary.material;
  const meets =
    confirmedAdditions >= limits.minConfirmedAdditions &&
    misses <= limits.tolerableValidLost &&
    falseAlarmsIntroduced <= limits.tolerableFalseAlarms;
  if (meets) {
    return {
      outcome: "act",
      reasons: [
        `material confirmed additions meet the minimum (${confirmedAdditions} ≥ ${limits.minConfirmedAdditions}), with misses ${misses} ≤ ${limits.tolerableValidLost} and false alarms introduced ${falseAlarmsIntroduced} ≤ ${limits.tolerableFalseAlarms}`,
      ],
    };
  }
  return {
    outcome: "leave-alone",
    reasons: [
      `a negative result: material confirmed additions ${confirmedAdditions} (minimum ${limits.minConfirmedAdditions}), misses ${misses} (tolerable ${limits.tolerableValidLost}), false alarms introduced ${falseAlarmsIntroduced} (tolerable ${limits.tolerableFalseAlarms})`,
    ],
  };
}

function outcomeOf(
  ordinary: Tally,
  limits: Limits,
  completion: Completion,
  cost: CostTotals,
  checks: LimitsCheck,
): Outcome {
  const reasons = baseReasons(checks, ordinary.pairedCases, completion, cost);
  const unknown = unknownReason(ordinary);
  if (unknown !== null) reasons.push(unknown);
  if (reasons.length > 0) return { outcome: "withhold", reasons };
  return actOrLeave(ordinary, limits);
}

/**
 * Grade the shuffled packet, join the verdicts back to the two arms, count
 * the paired cases and report the outcome against the predeclared limits.
 */
export function gradeStudy(
  sample: Sample,
  accounts: ReadonlyMap<string, FrozenAccount>,
  claims: readonly Claim[],
  packet: GradingPacket,
  verdictRaws: readonly unknown[],
  attempts: readonly Attempt[],
  limits: Limits,
): Graded {
  const verdict = readVerdicts(verdictRaws, packet);
  const perCase = perCaseStates(packet, verdict);
  const completion = completeCases(sample, accounts, firstAttempts(attempts));
  const completeSet = new Set(completion.complete.map((c) => c.id));
  const completePerCase: CaseStates = new Map();
  for (const [caseId, keys] of perCase) {
    if (completeSet.has(caseId)) completePerCase.set(caseId, keys);
  }
  const ordinary = tallyFor(
    completion.complete,
    completePerCase,
    (c) => !c.known,
  );
  const known = tallyFor(completion.complete, completePerCase, (c) => c.known);
  const claimsIgnored = claims.filter(
    (claim) => !completeSet.has(claim.case),
  ).length;
  const verdicts = verdictCountsOf(verdict, packet);
  const size = sizeOf(completion, sample, attempts);
  const cost = costOf(attempts);
  const checks = checksOf(cost, size.ordinaryComplete, limits);
  const outcome = outcomeOf(ordinary, limits, completion, cost, checks);
  return {
    grading: { ordinary, known, claimsIgnored, verdicts },
    size,
    cost,
    checks,
    outcome,
  };
}
