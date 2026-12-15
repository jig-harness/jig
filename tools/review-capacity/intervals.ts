/**
 * Sorted, disjoint lists of time intervals (`[fromMs, toMs)`), the shape
 * coverage, holds and a person's releases share.
 */
import type { Interval } from "./episodes.ts";

/** `intervals` sorted, with overlapping or touching ones joined. */
export function merged(intervals: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  const sorted = [...intervals].sort((a, b) => a.fromMs - b.fromMs);
  for (const next of sorted) {
    const last = out.at(-1);
    if (last !== undefined && next.fromMs <= last.toMs)
      last.toMs = Math.max(last.toMs, next.toMs);
    else if (next.toMs > next.fromMs) out.push({ ...next });
  }
  return out;
}

/** The parts of `intervals` inside `window`. */
export function clipped(
  intervals: readonly Interval[],
  window: Interval,
): Interval[] {
  return intervals
    .map((i) => ({
      fromMs: Math.max(i.fromMs, window.fromMs),
      toMs: Math.min(i.toMs, window.toMs),
    }))
    .filter((i) => i.toMs > i.fromMs);
}

/** The parts of `kept` that no interval of `removed` covers. */
export function subtracted(
  kept: readonly Interval[],
  removed: readonly Interval[],
): Interval[] {
  const cuts = merged(removed);
  const out: Interval[] = [];
  for (const interval of merged(kept)) {
    let start = interval.fromMs;
    for (const cut of cuts) {
      if (cut.toMs <= start || cut.fromMs >= interval.toMs) continue;
      if (cut.fromMs > start) out.push({ fromMs: start, toMs: cut.fromMs });
      start = Math.max(start, cut.toMs);
    }
    if (start < interval.toMs) out.push({ fromMs: start, toMs: interval.toMs });
  }
  return out;
}

/** The parts of `window` that no interval of `covered` covers. */
export function complement(
  covered: readonly Interval[],
  window: Interval,
): Interval[] {
  return subtracted([window], covered);
}

/** The index of the last interval of a sorted, disjoint list that starts at or before `ms`; -1 when none does. */
export function lastStarting(
  intervals: readonly Interval[],
  ms: number,
): number {
  let low = 0;
  let high = intervals.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((intervals[mid] as Interval).fromMs <= ms) low = mid + 1;
    else high = mid - 1;
  }
  return high;
}

/** The interval of a sorted, disjoint list that holds `ms`, if any. */
export function holding<T extends Interval>(
  intervals: readonly T[],
  ms: number,
): T | undefined {
  const found = intervals[lastStarting(intervals, ms)];
  return found !== undefined && ms < found.toMs ? found : undefined;
}

/** The distinct moments of `points` inside `window`, with its two ends, in order: where a piecewise series over it may change. */
export function cutsWithin(
  window: Interval,
  points: Iterable<number>,
): number[] {
  const cuts = new Set([window.fromMs, window.toMs, ...points]);
  return [...cuts]
    .filter((ms) => ms >= window.fromMs && ms <= window.toMs)
    .sort((a, b) => a - b);
}

/** The total length of `intervals`. */
export function totalMs(intervals: readonly Interval[]): number {
  return intervals.reduce((sum, i) => sum + (i.toMs - i.fromMs), 0);
}
