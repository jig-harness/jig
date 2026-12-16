/**
 * The protocol: every threshold, declared before any change is scored. A
 * protocol file replaces the default as a whole, and the report prints a short
 * digest of the values used, so a threshold edited after a result shows.
 */
import { createHash } from "node:crypto";
import { parseMs } from "../../plugin/shared/time.ts";

export interface Protocol {
  decisionOwner: string;
  windowDays: number;
  /** Window boundaries fall at whole `windowDays` from this instant, whatever the cut. */
  windowAnchor: string;
  baselineWindows: number;
  minSample: number;
  minPerStratum: number;
  coverageFloor: number;
  /** The least share of the baseline's changes, and of the window's, that lie in workloads both have enough of. */
  minComparable: number;
  /** A window is worse once its low bound is this far (a share) above the baseline's. */
  worseMargin: number;
  /** A window is clear once its high bound is no further above it than this. */
  recoveryMargin: number;
  warnWindows: number;
  recoverWindows: number;
  limits: {
    /** More late rounds than this is over. */
    lateRounds: number;
    /** At least this many unplanned interventions is over. */
    interventions: number;
    /** A first answer slower than this many hours is over. */
    answerHours: number;
  };
  opposing: {
    /** The least share of a change's lines a later change must reverse. */
    minReversedShare: number;
    /** The least undos between different owners before a path warns. */
    minUndos: number;
  };
}

export const DEFAULT_PROTOCOL: Protocol = {
  decisionOwner: "the line's decision owner",
  windowDays: 7,
  windowAnchor: "2026-01-05T00:00:00Z",
  baselineWindows: 2,
  minSample: 8,
  minPerStratum: 3,
  coverageFloor: 0.8,
  minComparable: 0.5,
  worseMargin: 0.2,
  recoveryMargin: 0.1,
  warnWindows: 2,
  recoverWindows: 2,
  limits: { lateRounds: 3, interventions: 1, answerHours: 24 },
  opposing: { minReversedShare: 0.5, minUndos: 2 },
};

const SHARES = new Set([
  "coverageFloor",
  "minComparable",
  "worseMargin",
  "recoveryMargin",
  "minReversedShare",
]);
const WHOLE = new Set([
  "windowDays",
  "baselineWindows",
  "minSample",
  "minPerStratum",
  "warnWindows",
  "recoverWindows",
  "minUndos",
]);

function checkNumber(key: string, value: number, where: string): string[] {
  if (!Number.isFinite(value) || value < 0)
    return [`${where}${key}: must be 0 or more`];
  if (SHARES.has(key) && value > 1)
    return [`${where}${key}: must be a share, 0 to 1`];
  if (WHOLE.has(key) && (!Number.isInteger(value) || value < 1))
    return [`${where}${key}: must be a whole number, 1 or more`];
  return [];
}

function checkField(
  key: string,
  fallback: unknown,
  value: unknown,
  where: string,
  errors: string[],
): void {
  if (typeof fallback === "object" && fallback !== null)
    check(fallback, value, `${where}${key}.`, errors);
  else if (typeof value !== typeof fallback)
    errors.push(`${where}${key}: must be a ${typeof fallback}`);
  else if (typeof value === "number")
    errors.push(...checkNumber(key, value, where));
}

function check(
  def: object,
  raw: unknown,
  where: string,
  errors: string[],
): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    errors.push(`${where}: must be an object`);
    return;
  }
  const given = raw as Record<string, unknown>;
  for (const key of Object.keys(given))
    if (!(key in def)) errors.push(`${where}${key}: not a protocol field`);
  for (const [key, fallback] of Object.entries(def))
    checkField(key, fallback, given[key], where, errors);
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

/** What the fields must be to each other, once each is valid on its own. */
function checkRelations(p: Protocol): string[] {
  return [
    ...(Number.isNaN(parseMs(p.windowAnchor))
      ? ["windowAnchor: is not an ISO 8601 instant"]
      : []),
    ...(p.worseMargin > 0 ? [] : ["worseMargin: must be more than 0"]),
    ...(p.recoveryMargin < p.worseMargin
      ? []
      : ["recoveryMargin: must be under worseMargin"]),
    ...(p.minComparable > 0 ? [] : ["minComparable: must be more than 0"]),
  ];
}

function canonical(value: unknown): string {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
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
