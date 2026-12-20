/**
 * Validation of simplification findings (requiring a concrete burden, a
 * concrete smaller alternative, grounded diff/context evidence, and explicit
 * checks of behaviour, recovery, observability and relevant performance
 * constraints; capped at advisory WARNING via Jig's lens rating rule) and
 * fresh-reader explanations (bound by SHA-256 digest to their variant's
 * whitelisted packet, distinguishing model proxies from human readers).
 */
import { isRecord } from "../../plugin/shared/guards.ts";
import { parseMs } from "../../plugin/shared/time.ts";
import {
  SEVERITIES,
  type Severity,
  rate,
} from "../../packages/harness/src/skills/review/lens-verdict.ts";
import type { FrozenCase } from "./cases.ts";
import type {
  CasePackets,
  ComprehensionQuestionKey,
  FreshReaderPacket,
} from "./packet.ts";

export const ARMS = ["ordinary", "self-review"] as const;
export type ReviewArm = (typeof ARMS)[number];

export const FINDING_CATEGORIES = [
  "redundant-state",
  "avoidable-abstraction",
  "style-only",
  "other",
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

export const GUARANTEE_STATUSES = [
  "preserved",
  "changed",
  "not-checked",
] as const;
export type GuaranteeStatus = (typeof GUARANTEE_STATUSES)[number];

export const PERF_GUARANTEE_STATUSES = [
  "preserved",
  "changed",
  "not-applicable",
  "not-checked",
] as const;
export type PerfGuaranteeStatus = (typeof PERF_GUARANTEE_STATUSES)[number];

export interface GuaranteeCheck<S extends string = GuaranteeStatus> {
  status: S;
  note: string;
}

export interface GuaranteeChecks {
  behaviour: GuaranteeCheck<GuaranteeStatus>;
  recovery: GuaranteeCheck<GuaranteeStatus>;
  observability: GuaranteeCheck<GuaranteeStatus>;
  performance: GuaranteeCheck<PerfGuaranteeStatus>;
}

export interface SimplificationFinding {
  case: string;
  arm: ReviewArm;
  lens: string | null;
  file: string;
  line: number | null;
  severity: Severity;
  effectiveSeverity: Severity;
  unverified: boolean;
  category: FindingCategory;
  burden: string;
  alternative: string;
  evidence: string[];
  groundedEvidence: string[];
  guaranteeChecks: GuaranteeChecks;
  diffDeltaLines: number | null;
  admissible: boolean;
  dropsGuarantee: boolean;
  shorterDiffOnly: boolean;
  inadmissibleReasons: string[];
}

export interface FindingsResult {
  findings: SimplificationFinding[];
  problems: string[];
  invalidCases: string[];
}

export const READER_KINDS = ["model-proxy", "human"] as const;
export type ReaderKind = (typeof READER_KINDS)[number];

export const READER_VARIANTS = ["baseline", "simplified"] as const;
export type ReaderVariant = (typeof READER_VARIANTS)[number];

export interface QuestionAnswer {
  explanation: string;
  evidence: string[];
}

export interface ReaderExplanation {
  case: string;
  packet: string;
  variant: ReaderVariant;
  readerKind: ReaderKind;
  readerId: string;
  frozenAtMs: number;
  answers: Record<ComprehensionQuestionKey, QuestionAnswer>;
}

export interface ExplanationsResult {
  explanations: ReaderExplanation[];
  problems: string[];
}

const EVIDENCE_RE = /^(.+):(-?)(\d+)$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isInEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return (
    typeof value === "string" && (allowed as readonly string[]).includes(value)
  );
}

function inDiffHunks(
  c: FrozenCase,
  path: string,
  oldSide: boolean,
  line: number,
): boolean {
  const file = c.files.find((f) => f.path === path);
  if (file === undefined) return false;
  return file.hunks.some((hunk) => {
    const start = oldSide ? hunk.oldStart : hunk.newStart;
    const count = oldSide ? hunk.oldLines : hunk.newLines;
    return line >= start && line <= start + Math.max(count, 1) - 1;
  });
}

function inContextChunks(
  packet: FreshReaderPacket,
  path: string,
  line: number,
): boolean {
  return packet.artifact.context.some(
    (chunk) => chunk.path === path && line >= chunk.from && line <= chunk.to,
  );
}

/** Check whether `ref` (`path:line` or `path:-line`) lies in the diff or bounded context. */
export function isGroundedEvidence(
  ref: string,
  c: FrozenCase,
  packet: FreshReaderPacket,
): boolean {
  const match = EVIDENCE_RE.exec(ref.trim());
  if (!match) return false;
  const path = match[1] ?? "";
  const oldSide = match[2] === "-";
  const line = Number(match[3]);
  if (!Number.isSafeInteger(line) || line < 1) return false;
  if (inDiffHunks(c, path, oldSide, line)) return true;
  return !oldSide && inContextChunks(packet, path, line);
}

function parseGuaranteeCheck<S extends string>(
  raw: unknown,
  allowed: readonly S[],
): GuaranteeCheck<S> | null {
  if (!isRecord(raw) || !isInEnum(raw.status, allowed)) return null;
  if (!isNonEmptyString(raw.note)) return null;
  return { status: raw.status, note: raw.note.trim() };
}

function parseGuaranteeChecks(raw: unknown): GuaranteeChecks | null {
  if (!isRecord(raw)) return null;
  const behaviour = parseGuaranteeCheck(raw.behaviour, GUARANTEE_STATUSES);
  const recovery = parseGuaranteeCheck(raw.recovery, GUARANTEE_STATUSES);
  const observability = parseGuaranteeCheck(
    raw.observability,
    GUARANTEE_STATUSES,
  );
  const performance = parseGuaranteeCheck(
    raw.performance,
    PERF_GUARANTEE_STATUSES,
  );
  if (
    behaviour === null ||
    recovery === null ||
    observability === null ||
    performance === null
  ) {
    return null;
  }
  return { behaviour, recovery, observability, performance };
}

function evaluateAdmissibility(
  c: FrozenCase,
  category: FindingCategory,
  burden: string,
  alternative: string,
  groundedEvidence: readonly string[],
  checks: GuaranteeChecks,
): {
  admissible: boolean;
  dropsGuarantee: boolean;
  shorterDiffOnly: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (burden.trim() === "") reasons.push("missing concrete burden");
  if (alternative.trim() === "") reasons.push("missing concrete alternative");
  if (groundedEvidence.length === 0) {
    reasons.push("no grounded evidence in diff or bounded context");
  }

  const dims: [string, string][] = [
    ["behaviour", checks.behaviour.status],
    ["recovery", checks.recovery.status],
    ["observability", checks.observability.status],
    ["performance", checks.performance.status],
  ];
  let dropsGuarantee = false;
  for (const [name, status] of dims) {
    if (status === "changed") {
      dropsGuarantee = true;
      reasons.push(`shortcut discards ${name} guarantee`);
    } else if (status === "not-checked") {
      reasons.push(`guarantee ${name} is not-checked`);
    }
  }
  if (
    checks.performance.status === "not-applicable" &&
    c.guarantees.performance.length > 0
  ) {
    reasons.push(
      "guarantee performance marked not-applicable despite declared performance constraints",
    );
  }

  const shorterDiffOnly = category === "style-only";
  if (shorterDiffOnly) {
    reasons.push(
      "style-only alternative or shorter diff alone earns no credit",
    );
  }
  return {
    admissible: reasons.length === 0,
    dropsGuarantee,
    shorterDiffOnly,
    reasons,
  };
}

function lookupCaseRow(
  raw: unknown,
  label: string,
  cases: ReadonlyMap<string, FrozenCase>,
  packets: ReadonlyMap<string, CasePackets>,
):
  | { row: Record<string, unknown>; c: FrozenCase; casePackets: CasePackets }
  | { problem: string } {
  if (!isRecord(raw) || !isNonEmptyString(raw.case)) {
    return { problem: `${label}: missing case id` };
  }
  const c = cases.get(raw.case);
  const casePackets = packets.get(raw.case);
  if (c === undefined || casePackets === undefined) {
    return { problem: `${label}: unknown or excluded case ${raw.case}` };
  }
  return { row: raw, c, casePackets };
}

function parseOptionalLine(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) {
    return value;
  }
  return undefined;
}

function parseEvidenceStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function validateFindingFields(
  row: Record<string, unknown>,
  label: string,
  caseId: string,
):
  | {
      arm: ReviewArm;
      file: string;
      line: number | null;
      category: FindingCategory;
      checks: GuaranteeChecks;
    }
  | { problem: string } {
  if (!isInEnum(row.arm, ARMS)) {
    return {
      problem: `${label} (${caseId}): arm must be ordinary or self-review`,
    };
  }
  if (!isNonEmptyString(row.file)) {
    return { problem: `${label} (${caseId}): file is required` };
  }
  const line = parseOptionalLine(row.line);
  if (line === undefined) {
    return {
      problem: `${label} (${caseId}): line must be a positive integer or null`,
    };
  }
  if (!isInEnum(row.category, FINDING_CATEGORIES)) {
    return {
      problem: `${label} (${caseId}): category must be one of ${FINDING_CATEGORIES.join(", ")}`,
    };
  }
  const checks = parseGuaranteeChecks(row.guaranteeChecks);
  if (checks === null) {
    return {
      problem: `${label} (${caseId}): guaranteeChecks (behaviour, recovery, observability, performance) required`,
    };
  }
  if (!isInEnum(row.severity, SEVERITIES)) {
    return {
      problem: `${label} (${caseId}): severity must be one of ${SEVERITIES.join(", ")}`,
    };
  }
  if (row.arm === "self-review" && !isNonEmptyString(row.lens)) {
    return {
      problem: `${label} (${caseId}): self-review findings require a lens`,
    };
  }
  return { arm: row.arm, file: row.file, line, category: row.category, checks };
}

function parseFindingRow(
  raw: unknown,
  index: number,
  cases: ReadonlyMap<string, FrozenCase>,
  packets: ReadonlyMap<string, CasePackets>,
): { finding: SimplificationFinding } | { problem: string } {
  const label = `finding row ${index + 1}`;
  const found = lookupCaseRow(raw, label, cases, packets);
  if ("problem" in found) return found;
  const { row, c, casePackets } = found;

  const fields = validateFindingFields(row, label, c.id);
  if ("problem" in fields) return fields;

  const severity = row.severity as Severity;
  const burden = typeof row.burden === "string" ? row.burden.trim() : "";
  const alternative =
    typeof row.alternative === "string" ? row.alternative.trim() : "";
  const evidence = parseEvidenceStrings(row.evidence);
  const groundedEvidence = evidence.filter((ref) =>
    isGroundedEvidence(ref, c, casePackets.baseline),
  );
  const verdict = evaluateAdmissibility(
    c,
    fields.category,
    burden,
    alternative,
    groundedEvidence,
    fields.checks,
  );
  const lens = isNonEmptyString(row.lens) ? row.lens : null;
  const rated = rate({
    lens: lens ?? "ordinary",
    file: fields.file,
    line: fields.line,
    severity,
    confidence: "medium",
    scenario: burden,
    impact: burden,
    fix: alternative,
    evidence: verdict.admissible ? groundedEvidence.join(", ") : "",
  });
  const diffDeltaLines =
    typeof row.diffDeltaLines === "number" &&
    Number.isFinite(row.diffDeltaLines)
      ? row.diffDeltaLines
      : null;

  return {
    finding: {
      case: c.id,
      arm: fields.arm,
      lens,
      file: fields.file,
      line: fields.line,
      severity,
      effectiveSeverity: rated.effective,
      unverified: rated.unverified,
      category: fields.category,
      burden,
      alternative,
      evidence,
      groundedEvidence,
      guaranteeChecks: fields.checks,
      diffDeltaLines,
      admissible: verdict.admissible,
      dropsGuarantee: verdict.dropsGuarantee,
      shorterDiffOnly: verdict.shorterDiffOnly,
      inadmissibleReasons: verdict.reasons,
    },
  };
}

/** Validate simplification findings from both review arms. */
export function readFindings(
  raws: readonly unknown[],
  cases: ReadonlyMap<string, FrozenCase>,
  packets: ReadonlyMap<string, CasePackets>,
): FindingsResult {
  const findings: SimplificationFinding[] = [];
  const problems: string[] = [];
  const invalidCases = new Set<string>();
  raws.forEach((raw, index) => {
    const parsed = parseFindingRow(raw, index, cases, packets);
    if ("problem" in parsed) {
      problems.push(parsed.problem);
      if (isRecord(raw) && isNonEmptyString(raw.case) && cases.has(raw.case)) {
        invalidCases.add(raw.case);
      }
    } else findings.push(parsed.finding);
  });
  return { findings, problems, invalidCases: [...invalidCases] };
}

function parseAnswer(raw: unknown): QuestionAnswer | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.explanation)) return null;
  if (raw.evidence !== undefined && !Array.isArray(raw.evidence)) return null;
  if (
    Array.isArray(raw.evidence) &&
    !raw.evidence.every((item) => typeof item === "string")
  ) {
    return null;
  }
  return {
    explanation: raw.explanation.trim(),
    evidence: parseEvidenceStrings(raw.evidence),
  };
}

function parseAllAnswers(
  raw: unknown,
): Record<ComprehensionQuestionKey, QuestionAnswer> | null {
  if (!isRecord(raw)) return null;
  const ownership = parseAnswer(raw.ownership);
  const criticalStateTransition = parseAnswer(raw.criticalStateTransition);
  const failureRecovery = parseAnswer(raw.failureRecovery);
  if (
    ownership === null ||
    criticalStateTransition === null ||
    failureRecovery === null
  ) {
    return null;
  }
  return { ownership, criticalStateTransition, failureRecovery };
}

function expectedPacketForVariant(
  variant: ReaderVariant,
  casePackets: CasePackets,
): FreshReaderPacket | null {
  return variant === "baseline" ? casePackets.baseline : casePackets.simplified;
}

function validateExplanationMeta(
  row: Record<string, unknown>,
  label: string,
  c: FrozenCase,
  casePackets: CasePackets,
):
  | {
      packet: string;
      variant: ReaderVariant;
      readerKind: ReaderKind;
      readerId: string;
      frozenAtMs: number;
    }
  | { problem: string } {
  if (!isInEnum(row.variant, READER_VARIANTS)) {
    return {
      problem: `${label} (${c.id}): variant must be baseline or simplified`,
    };
  }
  const expected = expectedPacketForVariant(row.variant, casePackets);
  if (expected === null) {
    return {
      problem: `${label} (${c.id}): variant simplified has no simplified artifact snapshot on this case`,
    };
  }
  if (!isNonEmptyString(row.packet) || row.packet !== expected.id) {
    return {
      problem: `${label} (${c.id}): packet digest does not match frozen ${row.variant} fresh-reader packet ${expected.id}`,
    };
  }
  if (!isInEnum(row.readerKind, READER_KINDS)) {
    return {
      problem: `${label} (${c.id}): readerKind must be model-proxy or human`,
    };
  }
  if (!isNonEmptyString(row.readerId)) {
    return { problem: `${label} (${c.id}): readerId is required` };
  }
  const frozenAtMs =
    typeof row.frozenAt === "string" && row.frozenAt.trim() !== ""
      ? parseMs(row.frozenAt)
      : Number.NaN;
  if (!Number.isFinite(frozenAtMs)) {
    return { problem: `${label} (${c.id}): frozenAt must be a UTC timestamp` };
  }
  return {
    packet: row.packet,
    variant: row.variant,
    readerKind: row.readerKind,
    readerId: row.readerId.trim(),
    frozenAtMs,
  };
}

function parseExplanationRow(
  raw: unknown,
  index: number,
  cases: ReadonlyMap<string, FrozenCase>,
  packets: ReadonlyMap<string, CasePackets>,
): { explanation: ReaderExplanation } | { problem: string } {
  const label = `explanation row ${index + 1}`;
  const found = lookupCaseRow(raw, label, cases, packets);
  if ("problem" in found) return found;
  const { row, c, casePackets } = found;

  const meta = validateExplanationMeta(row, label, c, casePackets);
  if ("problem" in meta) return meta;
  const answers = parseAllAnswers(row.answers);
  if (answers === null) {
    return {
      problem: `${label} (${c.id}): answers for ownership, criticalStateTransition and failureRecovery are required`,
    };
  }
  return {
    explanation: { case: c.id, ...meta, answers },
  };
}

/** Validate fresh-reader explanations bound to their variant's frozen whitelisted packet. */
export function readExplanations(
  raws: readonly unknown[],
  cases: ReadonlyMap<string, FrozenCase>,
  packets: ReadonlyMap<string, CasePackets>,
): ExplanationsResult {
  const explanations: ReaderExplanation[] = [];
  const problems: string[] = [];
  raws.forEach((raw, index) => {
    const parsed = parseExplanationRow(raw, index, cases, packets);
    if ("problem" in parsed) problems.push(parsed.problem);
    else explanations.push(parsed.explanation);
  });
  return { explanations, problems };
}
