// Scope: the figures kept for one measure in one period. Each part can be added
// to the same part of another period, so a month is the sum of its days.
import { HubStorageError } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";

/** The upper end of each histogram bucket. One more bucket takes what is above
 * them all. The bounds are part of every definition, so they never move. */
const HISTOGRAM_BOUNDS = [
  0, 10, 100, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12,
] as const;

export interface Stats {
  readonly total: number;
  /** The facts that stated a value. */
  readonly count: number;
  /** The facts of this measure in the period, whatever their dimensions. */
  readonly denominator: number;
  /** The facts here that did not state a value. They are not zeros. */
  readonly missing: number;
  readonly histogram: readonly number[];
}

export const EMPTY: Stats = {
  total: 0,
  count: 0,
  denominator: 0,
  missing: 0,
  histogram: [...HISTOGRAM_BOUNDS, null].map(() => 0),
};

export function ofValue(value: number | null): Stats {
  if (value === null) return { ...EMPTY, missing: 1 };
  const found = HISTOGRAM_BOUNDS.findIndex((bound) => value <= bound);
  const bucket = found === -1 ? HISTOGRAM_BOUNDS.length : found;
  return {
    ...EMPTY,
    total: value,
    count: 1,
    histogram: EMPTY.histogram.map((_, i) => Number(i === bucket)),
  };
}

export function add(a: Stats, b: Stats): Stats {
  return {
    total: a.total + b.total,
    count: a.count + b.count,
    denominator: a.denominator + b.denominator,
    missing: a.missing + b.missing,
    histogram: a.histogram.map((held, i) => held + (b.histogram[i] ?? 0)),
  };
}

/** What takes these figures away again when it is added. */
export const negated = (stats: Stats): Stats => ({
  total: -stats.total,
  count: -stats.count,
  denominator: -stats.denominator,
  missing: -stats.missing,
  histogram: stats.histogram.map((held) => -held),
});

/** The middle of these values, or of the two in the middle. */
export function medianOf(values: readonly number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  const upper = sorted[sorted.length >> 1];
  if (upper === undefined || sorted.length % 2 === 1) return upper;
  const lower = sorted[(sorted.length >> 1) - 1] ?? upper;
  return lower + Math.round((upper - lower) / 2);
}

/** Whether some set of facts can have these figures. */
export const possible = ({ count, missing, histogram }: Stats) =>
  count >= 0 && missing >= 0 && histogram.every((held) => held >= 0);

/** A sum past the safe integers is no longer exact and cannot be published. */
export const exact = ({ total }: Stats) => Number.isSafeInteger(total);

export const encodeStats = (stats: Stats) =>
  canonicalJson({ version: 1, ...stats });

const wholeNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value);

export function decodeStats(body: string): Stats {
  const value = parseStoredJson(body) as Partial<Stats> | undefined;
  const { total, count, denominator, missing, histogram } = value ?? {};
  if (
    !wholeNumber(total) ||
    !wholeNumber(count) ||
    !wholeNumber(denominator) ||
    !wholeNumber(missing) ||
    histogram?.length !== EMPTY.histogram.length ||
    !histogram.every(wholeNumber)
  )
    throw new HubStorageError("invalid-database", "invalid period summary");
  return { total, count, denominator, missing, histogram };
}
