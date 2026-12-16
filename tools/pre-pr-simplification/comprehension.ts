/**
 * Fresh-reader comprehension scoring (keeping model proxies separate from
 * measured human comprehension, and ordinary cases separate from controls)
 * and attempt/cost/limits/verdict accounting for the pre-PR simplification
 * study.
 */
import { isRecord } from "../../plugin/shared/guards.ts";
import type { FrozenCase } from "./cases.ts";
import type { ReaderKind, ReaderVariant } from "./findings.ts";
import {
  COMPREHENSION_QUESTIONS,
  type ComprehensionQuestionKey,
} from "./packet.ts";
import type { GradingPacket } from "./shuffle.ts";

export class GradeInputError extends Error {
  override name = "GradeInputError";
}

export const COMPREHENSION_VERDICTS = [
  "accurate",
  "error",
  "incomplete",
  "unknown",
] as const;
export type ComprehensionVerdictValue = (typeof COMPREHENSION_VERDICTS)[number];

export const ATTEMPT_STAGES = [
  "ordinary",
  "self-review",
  "fresh-reader",
  "grade",
] as const;
export type AttemptStage = (typeof ATTEMPT_STAGES)[number];

export interface Attempt {
  case: string;
  stage: AttemptStage;
  status: "complete" | "failed";
  latencyMs: number;
  cost: number;
}

export interface Limits {
  minCompleteOrdinarySample: number;
  maxCost: number;
  maxLatencyMs: number;
  minValidAdditions: number;
  tolerableValidLost: number;
  tolerableLostGuarantees: number;
  tolerableFalseAlarms: number;
  tolerableExplanationErrorIncrease: number;
}

export interface QuestionScore {
  checked: number;
  accurate: number;
  error: number;
  incomplete: number;
  unknown: number;
}

export interface VariantComprehensionScore {
  answers: number;
  accurate: number;
  errors: number;
  incomplete: number;
  unknown: number;
  errorRate: number | null;
  byQuestion: Record<ComprehensionQuestionKey, QuestionScore>;
}

export interface PairedComprehensionDelta {
  pairedKeys: number;
  baselineErrors: number;
  simplifiedErrors: number;
  errorDelta: number;
}

export interface ReaderKindComprehension {
  readerKind: ReaderKind;
  readers: number;
  baseline: VariantComprehensionScore;
  simplified: VariantComprehensionScore;
  ordinary: {
    baseline: VariantComprehensionScore;
    simplified: VariantComprehensionScore;
    paired: PairedComprehensionDelta;
  };
  controls: {
    baseline: VariantComprehensionScore;
    simplified: VariantComprehensionScore;
    paired: PairedComprehensionDelta;
  };
  paired: PairedComprehensionDelta;
}

export interface ComprehensionSummary {
  modelProxy: ReaderKindComprehension;
  human: ReaderKindComprehension;
  hasMeasuredHumanComprehension: boolean;
  ordinaryPairedCases: number;
  ordinaryValidAdditionPairedCases: number;
}

export interface StageCost {
  attempts: number;
  failed: number;
  retries: number;
  latencyMs: number;
  cost: number;
}

export interface CostSummary {
  attempts: number;
  failed: number;
  retries: number;
  latencyMs: number;
  cost: number;
  gradingLatencyMs: number;
  byStage: Record<AttemptStage, StageCost>;
}

export interface ParsedVerdict {
  id: string;
  verdict: string;
  evidence: string;
}

function nonNegNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new GradeInputError(`${name} must be a non-negative finite number`);
  }
  return value;
}

function wholeNumber(value: unknown, name: string): number {
  const n = nonNegNumber(value, name);
  if (!Number.isSafeInteger(n)) {
    throw new GradeInputError(`${name} must be a whole number`);
  }
  return n;
}

/** Validate predeclared study limits fixed before scoring. */
export function readLimits(raw: unknown): Limits {
  if (!isRecord(raw)) {
    throw new GradeInputError("limits must be a JSON object");
  }
  return {
    minCompleteOrdinarySample: wholeNumber(
      raw.minCompleteOrdinarySample,
      "minCompleteOrdinarySample",
    ),
    maxCost: nonNegNumber(raw.maxCost, "maxCost"),
    maxLatencyMs: nonNegNumber(raw.maxLatencyMs, "maxLatencyMs"),
    minValidAdditions: wholeNumber(raw.minValidAdditions, "minValidAdditions"),
    tolerableValidLost: wholeNumber(
      raw.tolerableValidLost,
      "tolerableValidLost",
    ),
    tolerableLostGuarantees: wholeNumber(
      raw.tolerableLostGuarantees,
      "tolerableLostGuarantees",
    ),
    tolerableFalseAlarms: wholeNumber(
      raw.tolerableFalseAlarms,
      "tolerableFalseAlarms",
    ),
    tolerableExplanationErrorIncrease: nonNegNumber(
      raw.tolerableExplanationErrorIncrease,
      "tolerableExplanationErrorIncrease",
    ),
  };
}

function resolveAttemptCase(
  stage: AttemptStage,
  rawCase: unknown,
  label: string,
): string {
  if (stage === "grade") {
    if (rawCase === undefined || rawCase === null || rawCase === "*") {
      return "*";
    }
    throw new GradeInputError(
      `${label}: grade stage applies to the shared packet and must use "*" or omit case`,
    );
  }
  if (typeof rawCase === "string" && rawCase.trim() !== "") {
    return rawCase.trim();
  }
  throw new GradeInputError(`${label}: case id is required`);
}

function parseAttemptRow(
  raw: unknown,
  index: number,
  cases: ReadonlyMap<string, FrozenCase>,
  excluded: ReadonlySet<string>,
): { attempt: Attempt; excluded: boolean } {
  const label = `attempt row ${index + 1}`;
  if (!isRecord(raw)) throw new GradeInputError(`${label} must be an object`);
  const stage = raw.stage;
  if (
    typeof stage !== "string" ||
    !(ATTEMPT_STAGES as readonly string[]).includes(stage)
  ) {
    throw new GradeInputError(
      `${label}: stage must be one of ${ATTEMPT_STAGES.join(", ")}`,
    );
  }
  const status = raw.status;
  if (status !== "complete" && status !== "failed") {
    throw new GradeInputError(`${label}: status must be complete or failed`);
  }
  const caseId = resolveAttemptCase(stage as AttemptStage, raw.case, label);
  const isKnown = caseId === "*" || cases.has(caseId);
  if (!isKnown && !excluded.has(caseId)) {
    throw new GradeInputError(`${label}: unknown case ${caseId}`);
  }
  return {
    attempt: {
      case: caseId,
      stage: stage as AttemptStage,
      status,
      latencyMs: nonNegNumber(raw.latencyMs, `${label}.latencyMs`),
      cost: nonNegNumber(raw.cost, `${label}.cost`),
    },
    excluded: !isKnown,
  };
}

/** Validate attempt records (counting all attempts, including failures and retries). */
export function readAttempts(
  raws: readonly unknown[],
  cases: ReadonlyMap<string, FrozenCase>,
  excluded: ReadonlySet<string>,
): { attempts: Attempt[]; onExcluded: number } {
  const attempts: Attempt[] = [];
  let onExcluded = 0;
  raws.forEach((raw, index) => {
    const parsed = parseAttemptRow(raw, index, cases, excluded);
    attempts.push(parsed.attempt);
    if (parsed.excluded) onExcluded += 1;
  });
  return { attempts, onExcluded };
}

export function indexVerdicts(
  raws: readonly unknown[],
  expectedIds: ReadonlySet<string>,
  incompleteIds: ReadonlySet<string> = new Set(),
): {
  byId: Map<string, ParsedVerdict>;
  missingIds: string[];
  duplicateIds: string[];
  unrecognizedIds: string[];
  ignoredIncomplete: number;
} {
  const counts = new Map<string, number>();
  const rawById = new Map<string, ParsedVerdict>();
  const unrecognized = new Set<string>();
  let ignoredIncomplete = 0;

  raws.forEach((raw, index) => {
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.trim() === "") {
      throw new GradeInputError(`verdict row ${index + 1}: id is required`);
    }
    if (typeof raw.verdict !== "string" || raw.verdict.trim() === "") {
      throw new GradeInputError(
        `verdict row ${index + 1}: verdict is required`,
      );
    }
    const id = raw.id.trim();
    if (!expectedIds.has(id)) {
      if (incompleteIds.has(id)) ignoredIncomplete += 1;
      else unrecognized.add(id);
      return;
    }
    counts.set(id, (counts.get(id) ?? 0) + 1);
    rawById.set(id, {
      id,
      verdict: raw.verdict.trim(),
      evidence: typeof raw.evidence === "string" ? raw.evidence.trim() : "",
    });
  });

  const duplicateIds: string[] = [];
  const byId = new Map<string, ParsedVerdict>();
  const missingIds: string[] = [];

  for (const id of expectedIds) {
    const seen = counts.get(id) ?? 0;
    if (seen === 0) missingIds.push(id);
    else if (seen > 1) duplicateIds.push(id);
    else {
      const entry = rawById.get(id);
      if (entry !== undefined) byId.set(id, entry);
    }
  }
  return {
    byId,
    missingIds,
    duplicateIds,
    unrecognizedIds: [...unrecognized].sort((a, b) => a.localeCompare(b)),
    ignoredIncomplete,
  };
}

export function summarizeCosts(attempts: readonly Attempt[]): {
  summary: CostSummary;
  firstStatus: Map<string, "complete" | "failed">;
} {
  const byStage: Record<AttemptStage, StageCost> = {
    ordinary: { attempts: 0, failed: 0, retries: 0, latencyMs: 0, cost: 0 },
    "self-review": {
      attempts: 0,
      failed: 0,
      retries: 0,
      latencyMs: 0,
      cost: 0,
    },
    "fresh-reader": {
      attempts: 0,
      failed: 0,
      retries: 0,
      latencyMs: 0,
      cost: 0,
    },
    grade: { attempts: 0, failed: 0, retries: 0, latencyMs: 0, cost: 0 },
  };
  const firstStatus = new Map<string, "complete" | "failed">();
  let totalLatency = 0;
  let totalCost = 0;
  let totalFailed = 0;
  let totalRetries = 0;

  for (const a of attempts) {
    const key = `${a.case}:${a.stage}`;
    const bucket = byStage[a.stage];
    bucket.attempts += 1;
    bucket.latencyMs += a.latencyMs;
    bucket.cost += a.cost;
    totalLatency += a.latencyMs;
    totalCost += a.cost;
    if (a.status === "failed") {
      bucket.failed += 1;
      totalFailed += 1;
    }
    if (firstStatus.has(key)) {
      bucket.retries += 1;
      totalRetries += 1;
    } else {
      firstStatus.set(key, a.status);
    }
  }
  return {
    summary: {
      attempts: attempts.length,
      failed: totalFailed,
      retries: totalRetries,
      latencyMs: totalLatency,
      cost: totalCost,
      gradingLatencyMs: byStage.grade.latencyMs,
      byStage,
    },
    firstStatus,
  };
}

function emptyQuestionScore(): QuestionScore {
  return { checked: 0, accurate: 0, error: 0, incomplete: 0, unknown: 0 };
}

function emptyVariantScore(): VariantComprehensionScore {
  return {
    answers: 0,
    accurate: 0,
    errors: 0,
    incomplete: 0,
    unknown: 0,
    errorRate: null,
    byQuestion: {
      ownership: emptyQuestionScore(),
      criticalStateTransition: emptyQuestionScore(),
      failureRecovery: emptyQuestionScore(),
    },
  };
}

function finalizeErrorRate(score: VariantComprehensionScore): void {
  const decisive = score.accurate + score.errors + score.incomplete;
  score.errorRate =
    decisive > 0 ? (score.errors + score.incomplete) / decisive : null;
}

function parseCompVerdict(raw: string | undefined): ComprehensionVerdictValue {
  return raw !== undefined &&
    (COMPREHENSION_VERDICTS as readonly string[]).includes(raw)
    ? (raw as ComprehensionVerdictValue)
    : "unknown";
}

function applyComprehensionVerdict(
  variantScore: VariantComprehensionScore,
  question: ComprehensionQuestionKey,
  verdict: ComprehensionVerdictValue,
): void {
  const qScore = variantScore.byQuestion[question];
  variantScore.answers += 1;
  qScore.checked += 1;
  if (verdict === "accurate") {
    variantScore.accurate += 1;
    qScore.accurate += 1;
  } else if (verdict === "error") {
    variantScore.errors += 1;
    qScore.error += 1;
  } else if (verdict === "incomplete") {
    variantScore.incomplete += 1;
    qScore.incomplete += 1;
  } else {
    variantScore.unknown += 1;
    qScore.unknown += 1;
  }
}

interface VariantCounts {
  decisive: number;
  errors: number;
}

/**
 * Aggregated per-(case, question) counts across all readers of one kind so
 * between-subject fresh-reader designs (different readers for baseline and
 * simplified) pair properly without overwriting or requiring the same readerId.
 */
interface QuestionSlot {
  caseId: string;
  question: ComprehensionQuestionKey;
  isOrdinary: boolean;
  baseline: VariantCounts;
  simplified: VariantCounts;
}

function isErrorVerdict(v: ComprehensionVerdictValue): boolean {
  return v === "error" || v === "incomplete";
}

function matchesScope(
  slot: QuestionSlot,
  filter: "all" | "ordinary" | "controls",
): boolean {
  if (filter === "ordinary") return slot.isOrdinary;
  if (filter === "controls") return !slot.isOrdinary;
  return true;
}

function computePairedDelta(
  slots: Iterable<QuestionSlot>,
  filter: "all" | "ordinary" | "controls",
): PairedComprehensionDelta {
  let pairedKeys = 0;
  let baselineErrors = 0;
  let simplifiedErrors = 0;
  for (const slot of slots) {
    if (!matchesScope(slot, filter)) continue;
    if (slot.baseline.decisive === 0 || slot.simplified.decisive === 0) {
      continue;
    }
    pairedKeys += 1;
    baselineErrors += slot.baseline.errors / slot.baseline.decisive;
    simplifiedErrors += slot.simplified.errors / slot.simplified.decisive;
  }
  return {
    pairedKeys,
    baselineErrors,
    simplifiedErrors,
    errorDelta: simplifiedErrors - baselineErrors,
  };
}

interface KindAccumulator {
  readers: Set<string>;
  all: Record<ReaderVariant, VariantComprehensionScore>;
  ordinary: Record<ReaderVariant, VariantComprehensionScore>;
  controls: Record<ReaderVariant, VariantComprehensionScore>;
  slots: Map<string, QuestionSlot>;
}

function makeAccumulator(): KindAccumulator {
  return {
    readers: new Set(),
    all: { baseline: emptyVariantScore(), simplified: emptyVariantScore() },
    ordinary: {
      baseline: emptyVariantScore(),
      simplified: emptyVariantScore(),
    },
    controls: {
      baseline: emptyVariantScore(),
      simplified: emptyVariantScore(),
    },
    slots: new Map(),
  };
}

function finalizeKind(
  readerKind: ReaderKind,
  acc: KindAccumulator,
): ReaderKindComprehension {
  for (const variant of ["baseline", "simplified"] as const) {
    finalizeErrorRate(acc.all[variant]);
    finalizeErrorRate(acc.ordinary[variant]);
    finalizeErrorRate(acc.controls[variant]);
  }
  return {
    readerKind,
    readers: acc.readers.size,
    baseline: acc.all.baseline,
    simplified: acc.all.simplified,
    ordinary: {
      baseline: acc.ordinary.baseline,
      simplified: acc.ordinary.simplified,
      paired: computePairedDelta(acc.slots.values(), "ordinary"),
    },
    controls: {
      baseline: acc.controls.baseline,
      simplified: acc.controls.simplified,
      paired: computePairedDelta(acc.slots.values(), "controls"),
    },
    paired: computePairedDelta(acc.slots.values(), "all"),
  };
}

function countOrdinaryPairedCases(
  accumulators: Iterable<KindAccumulator>,
): Set<string> {
  const cases = new Set<string>();
  for (const accumulator of accumulators) {
    const pairedQuestionsByCase = new Map<
      string,
      Set<ComprehensionQuestionKey>
    >();
    for (const slot of accumulator.slots.values()) {
      if (
        slot.isOrdinary &&
        slot.baseline.decisive > 0 &&
        slot.simplified.decisive > 0
      ) {
        const questions = pairedQuestionsByCase.get(slot.caseId) ?? new Set();
        questions.add(slot.question);
        pairedQuestionsByCase.set(slot.caseId, questions);
      }
    }
    for (const [caseId, questions] of pairedQuestionsByCase) {
      if (
        COMPREHENSION_QUESTIONS.every((question) => questions.has(question.key))
      ) {
        cases.add(caseId);
      }
    }
  }
  return cases;
}

export function scoreComprehension(
  packet: GradingPacket,
  verdictsById: ReadonlyMap<string, ParsedVerdict>,
  caseById: ReadonlyMap<string, FrozenCase>,
  validAdditionCases: ReadonlySet<string> = new Set(),
): { summary: ComprehensionSummary; decisive: number; unknown: number } {
  const acc: Record<ReaderKind, KindAccumulator> = {
    "model-proxy": makeAccumulator(),
    human: makeAccumulator(),
  };
  let decisive = 0;
  let unknown = 0;

  for (const entry of packet.comprehensions) {
    const owner = packet.comprehensionOwners.get(entry.id);
    const c = owner ? caseById.get(owner.case) : undefined;
    if (owner === undefined || c === undefined) continue;
    const isOrdinary = c.controlKind === "ordinary";
    const verdict = parseCompVerdict(verdictsById.get(entry.id)?.verdict);
    if (verdict === "unknown") unknown += 1;
    else decisive += 1;

    const bucket = acc[owner.readerKind];
    bucket.readers.add(owner.readerId);
    applyComprehensionVerdict(
      bucket.all[owner.variant],
      owner.question,
      verdict,
    );
    applyComprehensionVerdict(
      (isOrdinary ? bucket.ordinary : bucket.controls)[owner.variant],
      owner.question,
      verdict,
    );
    if (verdict !== "unknown") {
      const slotKey = `${owner.case}\0${owner.question}`;
      const slot = bucket.slots.get(slotKey) ?? {
        caseId: owner.case,
        question: owner.question,
        isOrdinary,
        baseline: { decisive: 0, errors: 0 },
        simplified: { decisive: 0, errors: 0 },
      };
      slot[owner.variant].decisive += 1;
      slot[owner.variant].errors += Number(isErrorVerdict(verdict));
      bucket.slots.set(slotKey, slot);
    }
  }

  const modelProxy = finalizeKind("model-proxy", acc["model-proxy"]);
  const human = finalizeKind("human", acc.human);
  const ordinaryPairedCases = countOrdinaryPairedCases(Object.values(acc));
  return {
    summary: {
      modelProxy,
      human,
      hasMeasuredHumanComprehension: human.readers > 0,
      ordinaryPairedCases: ordinaryPairedCases.size,
      ordinaryValidAdditionPairedCases: [...ordinaryPairedCases].filter(
        (caseId) => validAdditionCases.has(caseId),
      ).length,
    },
    decisive,
    unknown,
  };
}

/**
 * Paired ordinary-case explanation-error delta (`simplified - baseline`)
 * over matched `(case, question)` slots for the same reader kind. Controls
 * are never pooled into ordinary-case regression checks.
 */
export function ordinaryExplanationErrorDelta(
  group: ReaderKindComprehension,
): number {
  return group.ordinary.paired.errorDelta;
}
