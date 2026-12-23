/**
 * The protocol: every threshold declared before anything is scored. A protocol
 * file replaces the default as a whole, and the report prints a short digest
 * of the values, so a threshold edited after a result shows.
 */
import { createHash } from "node:crypto";

export interface Protocol {
  /** The primary follow-up window, in days (the reference study uses 28). */
  windowDays: number;
  /** The second reading of every change, in days (the reference study uses 14). */
  secondWindowDays: number;
  candidate: {
    /** The least number of the base change's lines the later change must touch. */
    minLines: number;
    /** The least share of the later change those lines must be. */
    minShare: number;
    /** The most days after the base change merged a candidate may arrive. */
    withinDays: number;
  };
  /** Conventional Commit types that make a later change a repair. */
  repairTypes: string[];
  /** Declared fallback when a later change has no declared commit type. */
  repairTitlePatterns: string[];
  /** Declared label fallback when a later change has no declared commit type. */
  repairLabels: string[];
  /** A later change that is mechanical is left out of tracing and repairs. */
  mechanical: {
    commitTypes: string[];
    titlePatterns: string[];
  };
  /** Path globs the repository declares as derived, generated, vendored or lock files. */
  leftOutPaths: string[];
  /** Added and removed non-whitespace lines: small, medium, else large. */
  sizeBands: {
    smallMaxLines: number;
    mediumMaxLines: number;
  };
  /** The seeded audit sheet: row counts from each hidden group. */
  audit: {
    seed: number;
    flagged: number;
    looselyFlagged: number;
    unflagged: number;
  };
}

export const DEFAULT_PROTOCOL: Protocol = {
  windowDays: 28,
  secondWindowDays: 14,
  candidate: { minLines: 3, minShare: 0.5, withinDays: 28 },
  repairTypes: ["fix"],
  repairTitlePatterns: ["^fix\\b", "\\brepair\\b"],
  repairLabels: ["bug", "fix"],
  mechanical: {
    commitTypes: ["release", "deps"],
    titlePatterns: [
      "^chore\\((?:release|deps)\\)",
      "\\bregenerat(?:e|ed|ion)\\b",
      "\\bdependency (?:update|upgrade)\\b",
    ],
  },
  leftOutPaths: [
    "*.lock",
    "*.lockb",
    "bun.lock",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "dist/**",
    "vendor/**",
  ],
  sizeBands: { smallMaxLines: 10, mediumMaxLines: 100 },
  audit: { seed: 1, flagged: 5, looselyFlagged: 5, unflagged: 5 },
};

const SHARES = new Set(["minShare"]);
const WHOLE = new Set([
  "windowDays",
  "secondWindowDays",
  "minLines",
  "withinDays",
  "smallMaxLines",
  "mediumMaxLines",
  "seed",
  "flagged",
  "looselyFlagged",
  "unflagged",
]);
const PATTERNS = new Set(["repairTitlePatterns"]);

function checkNumber(key: string, value: number, where: string): string[] {
  if (!Number.isFinite(value) || value < 0)
    return [`${where}${key}: must be 0 or more`];
  if (SHARES.has(key) && value > 1)
    return [`${where}${key}: must be a share, 0 to 1`];
  if (WHOLE.has(key) && !Number.isInteger(value))
    return [`${where}${key}: must be a whole number`];
  const mayBeZero = new Set([
    "smallMaxLines",
    "seed",
    "flagged",
    "looselyFlagged",
    "unflagged",
  ]);
  if (WHOLE.has(key) && !mayBeZero.has(key) && value < 1)
    return [`${where}${key}: must be 1 or more`];
  return [];
}

function checkStrings(key: string, value: unknown, where: string): string[] {
  if (!Array.isArray(value)) return [`${where}${key}: must be a list`];
  const errors: string[] = [];
  value.forEach((x, i) => {
    if (typeof x !== "string" || x === "")
      errors.push(`${where}${key}[${i}]: must be a non-empty string`);
    else if (PATTERNS.has(key)) {
      try {
        new RegExp(x, "i");
      } catch {
        errors.push(`${where}${key}[${i}]: is not a valid pattern`);
      }
    }
  });
  return errors;
}

function checkField(
  key: string,
  fallback: unknown,
  value: unknown,
  where: string,
  errors: string[],
): void {
  if (Array.isArray(fallback)) {
    errors.push(...checkStrings(key, value, where));
  } else if (typeof fallback === "object" && fallback !== null) {
    check(fallback, value, `${where}${key}.`, errors);
  } else if (typeof value !== typeof fallback) {
    errors.push(`${where}${key}: must be a ${typeof fallback}`);
  } else if (typeof value === "number") {
    errors.push(...checkNumber(key, value, where));
  }
}

function check(
  def: object,
  raw: unknown,
  where: string,
  errors: string[],
): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    errors.push(`${where || "protocol"}: must be an object`);
    return;
  }
  const given = raw as Record<string, unknown>;
  for (const key of Object.keys(given))
    if (!(key in def)) errors.push(`${where}${key}: not a protocol field`);
  for (const [key, fallback] of Object.entries(def))
    checkField(key, fallback, given[key], where, errors);
}

function checkRelations(p: Protocol): string[] {
  const errors: string[] = [];
  if (p.secondWindowDays > p.windowDays)
    errors.push("secondWindowDays: must not exceed windowDays");
  if (p.candidate.withinDays > p.windowDays)
    errors.push("candidate.withinDays: must not exceed windowDays");
  if (p.candidate.minLines < 1)
    errors.push("candidate.minLines: must be 1 or more");
  if (p.candidate.minShare <= 0)
    errors.push("candidate.minShare: must be more than 0");
  if (p.sizeBands.smallMaxLines >= p.sizeBands.mediumMaxLines)
    errors.push("sizeBands: smallMaxLines must be under mediumMaxLines");
  return errors;
}

/** A protocol file: every field present, no other. */
export function parseProtocol(raw: unknown): {
  protocol?: Protocol;
  errors: string[];
} {
  const errors: string[] = [];
  check(DEFAULT_PROTOCOL, raw, "", errors);
  if (errors.length === 0) errors.push(...checkRelations(raw as Protocol));
  return errors.length > 0 ? { errors } : { protocol: raw as Protocol, errors };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((v) => canonical(v)).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(",")}}`;
}

/** The first 12 hex digits of the SHA-256 of the protocol's canonical form. */
export function digest(protocol: Protocol): string {
  return createHash("sha256")
    .update(canonical(protocol))
    .digest("hex")
    .slice(0, 12);
}
