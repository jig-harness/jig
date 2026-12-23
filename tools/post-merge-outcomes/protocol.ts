/**
 * The protocol: every threshold declared before anything is scored. A protocol
 * file replaces the default as a whole, and the report prints a short digest
 * of the values, so a threshold edited after a result shows.
 */
import { createHash } from "node:crypto";
import { isRecord } from "../../lib/record.ts";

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
  /** Declared repair classification signals (e.g. Conventional Commit types). */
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
const ZERO_ALLOWED = new Set([
  "smallMaxLines",
  "seed",
  "flagged",
  "looselyFlagged",
  "unflagged",
]);
const PATTERN_FIELDS = new Set(["repairTitlePatterns", "titlePatterns"]);

function validateNumeric(key: string, value: number, path: string): string[] {
  if (!Number.isFinite(value) || value < 0)
    return [`${path}${key}: must be 0 or more`];
  if (SHARES.has(key) && value > 1)
    return [`${path}${key}: must be a share, 0 to 1`];
  if (!WHOLE.has(key)) return [];
  if (!Number.isInteger(value))
    return [`${path}${key}: must be a whole number`];
  if (!ZERO_ALLOWED.has(key) && value < 1)
    return [`${path}${key}: must be 1 or more`];
  return [];
}

function validatePattern(pattern: string, label: string): string | null {
  try {
    new RegExp(pattern, "i");
    return null;
  } catch {
    return `${label}: is not a valid pattern`;
  }
}

function validateStringList(
  key: string,
  value: unknown,
  path: string,
): { items: string[]; errors: string[] } {
  if (!Array.isArray(value))
    return { items: [], errors: [`${path}${key}: must be a list`] };
  const errors: string[] = [];
  const items: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string" || item.trim() === "") {
      errors.push(`${path}${key}[${i}]: must be a non-empty string`);
      continue;
    }
    if (PATTERN_FIELDS.has(key)) {
      const bad = validatePattern(item, `${path}${key}[${i}]`);
      if (bad !== null) {
        errors.push(bad);
        continue;
      }
    }
    items.push(item);
  }
  return { items, errors };
}

function validateSection(
  template: Record<string, unknown>,
  raw: unknown,
  path: string,
  errors: string[],
): Record<string, unknown> {
  if (!isRecord(raw)) {
    errors.push(`${path || "protocol"}: must be an object`);
    return {};
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(template, key))
      errors.push(`${path}${key}: not a protocol field`);
  }
  const clean: Record<string, unknown> = {};
  for (const [key, fallback] of Object.entries(template)) {
    const value = Object.hasOwn(raw, key) ? raw[key] : undefined;
    clean[key] = validateEntry(key, fallback, value, path, errors);
  }
  return clean;
}

function validateEntry(
  key: string,
  fallback: unknown,
  value: unknown,
  path: string,
  errors: string[],
): unknown {
  if (Array.isArray(fallback)) {
    const list = validateStringList(key, value, path);
    errors.push(...list.errors);
    return list.items;
  }
  if (isRecord(fallback))
    return validateSection(fallback, value, `${path}${key}.`, errors);
  if (typeof value !== typeof fallback) {
    errors.push(`${path}${key}: must be a ${typeof fallback}`);
    return fallback;
  }
  if (typeof value === "number")
    errors.push(...validateNumeric(key, value, path));
  return value;
}

function validateRelations(p: Protocol): string[] {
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
  const clean = validateSection(
    DEFAULT_PROTOCOL as unknown as Record<string, unknown>,
    raw,
    "",
    errors,
  );
  if (errors.length === 0)
    errors.push(...validateRelations(clean as unknown as Protocol));
  return errors.length > 0
    ? { errors }
    : { protocol: clean as unknown as Protocol, errors };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (isRecord(value)) {
    const pairs = Object.keys(value)
      .sort((a, b) => a.localeCompare(b))
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`);
    return `{${pairs.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The first 12 hex digits of the SHA-256 of the protocol's canonical form. */
export function digest(protocol: Protocol): string {
  return createHash("sha256")
    .update(stableJson(protocol))
    .digest("hex")
    .slice(0, 12);
}
