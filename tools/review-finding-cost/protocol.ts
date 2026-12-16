/**
 * Predeclared study protocol for measuring review finding investigation and
 * repair costs against independent evidence. Every threshold is fixed before
 * scoring, and the report prints a short SHA-256 digest of the canonical
 * protocol so any post-hoc threshold change is visible.
 */
import { createHash } from "node:crypto";
import { isRecord } from "../../plugin/shared/guards.ts";

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Protocol {
  decisionOwner: string;
  /** Minimum graded ordinary changes before supporting a wider trial. */
  minGradedSample: number;
  /** Minimum share (0..1) of ordinary changes with complete spend and grading coverage. */
  minCoverage: number;
  /** Maximum share (0..1) of ordinary findings whose independent verdict is unresolved or disputed. */
  maxUnresolvedShare: number;
  /** Severity levels treated as severe defects when judging risk of loss. */
  severeLevels: Severity[];
  /** Maximum verified severe findings allowed to lose actionable-patch status in replay. */
  maxSevereFindingsLost: number;
  /** Maximum total verified findings allowed to lose actionable-patch status in replay. */
  maxValidFindingsLost: number;
  /** Minimum conservative simulated share (0..1) of downstream responding spend avoided to justify a trial. */
  minAvoidableSpendShare: number;
  /** Minimum count of observed proof-gap actionable patches in the ordinary sample before judging the alternative. */
  minProofGapPatches: number;
}

export const DEFAULT_PROTOCOL: Protocol = {
  decisionOwner: "the repository's review maintainer",
  minGradedSample: 4,
  minCoverage: 0.8,
  maxUnresolvedShare: 0.25,
  severeLevels: ["critical", "high"],
  maxSevereFindingsLost: 0,
  maxValidFindingsLost: 0,
  minAvoidableSpendShare: 0.2,
  minProofGapPatches: 2,
};

const VALID_SEVERITIES = new Set<string>(SEVERITIES);

type NumberRule = "share" | "positive-int" | "non-negative-int";

const NUMBER_RULES: ReadonlyArray<readonly [keyof Protocol, NumberRule]> = [
  ["minGradedSample", "positive-int"],
  ["minCoverage", "share"],
  ["maxUnresolvedShare", "share"],
  ["maxSevereFindingsLost", "non-negative-int"],
  ["maxValidFindingsLost", "non-negative-int"],
  ["minAvoidableSpendShare", "share"],
  ["minProofGapPatches", "positive-int"],
];

function validateNumber(
  key: string,
  value: unknown,
  rule: NumberRule,
): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return `${key}: must be a finite number`;
  }
  if (rule === "share") {
    return value >= 0 && value <= 1
      ? null
      : `${key}: must be a share between 0 and 1`;
  }
  const min = rule === "positive-int" ? 1 : 0;
  return Number.isInteger(value) && value >= min
    ? null
    : `${key}: must be a whole number of at least ${min}`;
}

function checkSevereLevels(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) {
    return "severeLevels: must be a non-empty list of severities";
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !VALID_SEVERITIES.has(item)) {
      return `severeLevels: unknown severity ${JSON.stringify(item)}`;
    }
    if (seen.has(item)) {
      return `severeLevels: duplicate severity ${JSON.stringify(item)}`;
    }
    seen.add(item);
  }
  return null;
}

/** Validate a full replacement protocol object (every field present, no extras). */
export function parseProtocol(raw: unknown): {
  protocol?: Protocol;
  errors: string[];
} {
  if (!isRecord(raw)) return { errors: ["protocol: must be an object"] };
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULT_PROTOCOL)) errors.push(`${key}: not a protocol field`);
  }
  if (
    typeof raw.decisionOwner !== "string" ||
    raw.decisionOwner.trim() === ""
  ) {
    errors.push("decisionOwner: must be a non-empty string");
  }
  for (const [key, rule] of NUMBER_RULES) {
    const err = validateNumber(key, raw[key], rule);
    if (err !== null) errors.push(err);
  }
  const severeErr = checkSevereLevels(raw.severeLevels);
  if (severeErr !== null) errors.push(severeErr);

  if (
    errors.length === 0 &&
    (raw.maxSevereFindingsLost as number) > (raw.maxValidFindingsLost as number)
  ) {
    errors.push("maxSevereFindingsLost: cannot exceed maxValidFindingsLost");
  }
  if (errors.length > 0) return { errors };
  return {
    protocol: {
      decisionOwner: (raw.decisionOwner as string).trim(),
      minGradedSample: raw.minGradedSample as number,
      minCoverage: raw.minCoverage as number,
      maxUnresolvedShare: raw.maxUnresolvedShare as number,
      severeLevels: [...(raw.severeLevels as Severity[])],
      maxSevereFindingsLost: raw.maxSevereFindingsLost as number,
      maxValidFindingsLost: raw.maxValidFindingsLost as number,
      minAvoidableSpendShare: raw.minAvoidableSpendShare as number,
      minProofGapPatches: raw.minProofGapPatches as number,
    },
    errors: [],
  };
}

/** Short SHA-256 digest (12 hex chars) of the protocol's canonical JSON form. */
export function protocolDigest(protocol: Protocol): string {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(protocol).sort((a, b) => a.localeCompare(b))) {
    ordered[key] = protocol[key as keyof Protocol];
  }
  return createHash("sha256")
    .update(JSON.stringify(ordered))
    .digest("hex")
    .slice(0, 12);
}
