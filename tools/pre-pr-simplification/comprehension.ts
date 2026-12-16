/**
 * Fresh-reader comprehension scoring (keeping model proxies strictly separate
 * from measured human comprehension) and attempt/cost/limits accounting for
 * the pre-PR simplification study.
 */
import { isRecord } from "../../plugin/shared/guards.ts";
import type { FrozenCase } from "./cases.ts";
import type { ReaderKind, ReaderVariant } from "./findings.ts";
import type { ComprehensionQuestionKey } from "./packet.ts";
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

export interface ReaderKindComprehension {
  readerKind: ReaderKind;
  readers: number;
  baseline: VariantComprehensionScore;
  simplified: VariantComprehensionScore;
}

export interface ComprehensionSummary {
  modelProxy: ReaderKindComprehension;
  human: ReaderKindComprehension;
  hasMeasuredHumanComprehension: boolean;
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
    tolerableExplanationErrorIncrease: wholeNumber(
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
  if (stage === "grade" && (rawCase === undefined || rawCase === "*")) {
    return "*";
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
): {
  byId: Map<string, ParsedVerdict>;
  missingIds: string[];
  duplicateIds: string[];
} {
  const counts = new Map<string, number>();
  const rawById = new Map<string, ParsedVerdict>();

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
  return { byId, missingIds, duplicateIds };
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

function applyComprehensionVerdict(
  variantScore: VariantComprehensionScore,
  question: ComprehensionQuestionKey,
  raw: string | undefined,
): "decisive" | "unknown" {
  const qScore = variantScore.byQuestion[question];
  variantScore.answers += 1;
  qScore.checked += 1;
  const valid =
    raw !== undefined &&
    (COMPREHENSION_VERDICTS as readonly string[]).includes(raw)
      ? (raw as ComprehensionVerdictValue)
      : "unknown";
  if (valid === "accurate") {
    variantScore.accurate += 1;
    qScore.accurate += 1;
    return "decisive";
  }
  if (valid === "error") {
    variantScore.errors += 1;
    qScore.error += 1;
    return "decisive";
  }
  if (valid === "incomplete") {
    variantScore.incomplete += 1;
    qScore.incomplete += 1;
    return "decisive";
  }
  variantScore.unknown += 1;
  qScore.unknown += 1;
  return "unknown";
}

export function scoreComprehension(
  packet: GradingPacket,
  verdictsById: ReadonlyMap<string, ParsedVerdict>,
  completeCaseIds: ReadonlySet<string>,
): { summary: ComprehensionSummary; decisive: number; unknown: number } {
  const readersByKind: Record<ReaderKind, Set<string>> = {
    "model-proxy": new Set(),
    human: new Set(),
  };
  const buckets: Record<
    ReaderKind,
    Record<ReaderVariant, VariantComprehensionScore>
  > = {
    "model-proxy": {
      baseline: emptyVariantScore(),
      simplified: emptyVariantScore(),
    },
    human: {
      baseline: emptyVariantScore(),
      simplified: emptyVariantScore(),
    },
  };
  let decisive = 0;
  let unknown = 0;

  for (const entry of packet.comprehensions) {
    const owner = packet.comprehensionOwners.get(entry.id);
    if (owner === undefined || !completeCaseIds.has(owner.case)) continue;
    readersByKind[owner.readerKind].add(owner.readerId);
    const kind = applyComprehensionVerdict(
      buckets[owner.readerKind][owner.variant],
      owner.question,
      verdictsById.get(entry.id)?.verdict,
    );
    if (kind === "decisive") decisive += 1;
    else unknown += 1;
  }

  for (const kind of ["model-proxy", "human"] as const) {
    finalizeErrorRate(buckets[kind].baseline);
    finalizeErrorRate(buckets[kind].simplified);
  }
  const humanReaders = readersByKind.human.size;
  return {
    summary: {
      modelProxy: {
        readerKind: "model-proxy",
        readers: readersByKind["model-proxy"].size,
        baseline: buckets["model-proxy"].baseline,
        simplified: buckets["model-proxy"].simplified,
      },
      human: {
        readerKind: "human",
        readers: humanReaders,
        baseline: buckets.human.baseline,
        simplified: buckets.human.simplified,
      },
      hasMeasuredHumanComprehension: humanReaders > 0,
    },
    decisive,
    unknown,
  };
}

export function explanationErrorDelta(group: ReaderKindComprehension): number {
  if (group.simplified.answers === 0 || group.baseline.answers === 0) return 0;
  const baseErr = group.baseline.errors + group.baseline.incomplete;
  const simpErr = group.simplified.errors + group.simplified.incomplete;
  return simpErr - baseErr;
}
