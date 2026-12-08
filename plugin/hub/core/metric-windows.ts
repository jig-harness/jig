/**
 * The metrics `health` reads, kept in memory over a sliding window
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)).
 *
 * Each sample is kept until it is older than the longest window a
 * threshold reads (`KEEP_MS`), and each metric keeps at most
 * `MOST_SAMPLES`, the oldest going first, so a burst cannot grow the
 * process without bound. A percentile is the nearest-rank one over the
 * samples inside its window; a window with no sample answers null, which
 * `health` reads as nothing to judge.
 */
import type { MetricSample } from "./observability.ts";

/** The longest window a threshold reads: an hour. */
const KEEP_MS = 60 * 60_000;
/** The most samples one metric keeps. */
const MOST_SAMPLES = 20_000;

/** Which samples of a metric count: those whose labels hold these values (a `!` prefix excludes one). */
export type LabelFilter = Readonly<Record<string, string>>;

export interface KeptSample {
  readonly at: number;
  readonly value: number;
  readonly labels: Readonly<Record<string, string>>;
}

function matches(
  labels: KeptSample["labels"],
  filter: LabelFilter | undefined,
) {
  if (filter === undefined) return true;
  return Object.entries(filter).every(([key, wanted]) =>
    wanted.startsWith("!")
      ? labels[key] !== wanted.slice(1)
      : labels[key] === wanted,
  );
}

/** The nearest-rank percentile `p` (0 to 100) of `values`; null for none. */
export function percentile(
  values: readonly number[],
  p: number,
): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
}

export interface MetricWindows {
  /** Keeps one sample. */
  record(sample: MetricSample): void;
  /** The values of `name` since `since` that `filter` lets through. */
  values(name: string, since: number, filter?: LabelFilter): number[];
  /** Their sum; 0 for none. */
  sum(name: string, since: number, filter?: LabelFilter): number;
  /** The percentile `p` of them; null for none. */
  percentile(
    name: string,
    since: number,
    p: number,
    filter?: LabelFilter,
  ): number | null;
  /** The newest sample of `name` per distinct label set, for a gauge. */
  latest(name: string, filter?: LabelFilter): readonly KeptSample[];
  /** Every metric name holding a sample. */
  names(): string[];
}

export function metricWindows(now: () => number): MetricWindows {
  const kept = new Map<string, KeptSample[]>();
  const trim = (list: KeptSample[]) => {
    const oldest = now() - KEEP_MS;
    let drop = 0;
    while (drop < list.length && (list[drop]?.at ?? 0) < oldest) drop++;
    if (list.length - drop > MOST_SAMPLES) drop = list.length - MOST_SAMPLES;
    if (drop > 0) list.splice(0, drop);
  };
  const values = (name: string, since: number, filter?: LabelFilter) =>
    (kept.get(name) ?? [])
      .filter((sample) => sample.at >= since && matches(sample.labels, filter))
      .map((sample) => sample.value);
  return {
    record: (sample) => {
      if (!Number.isFinite(sample.value)) return;
      let list = kept.get(sample.name);
      if (list === undefined) {
        list = [];
        kept.set(sample.name, list);
      }
      list.push({ at: sample.at, value: sample.value, labels: sample.labels });
      trim(list);
    },
    values,
    sum: (name, since, filter) =>
      values(name, since, filter).reduce((total, value) => total + value, 0),
    percentile: (name, since, p, filter) =>
      percentile(values(name, since, filter), p),
    latest: (name, filter) => {
      const newest = new Map<string, KeptSample>();
      for (const sample of kept.get(name) ?? []) {
        if (!matches(sample.labels, filter)) continue;
        const key = JSON.stringify(
          Object.entries(sample.labels).sort(([a], [b]) => a.localeCompare(b)),
        );
        const held = newest.get(key);
        if (held === undefined || held.at <= sample.at) newest.set(key, sample);
      }
      return [...newest.values()];
    },
    names: () =>
      [...kept.keys()].filter((name) => (kept.get(name)?.length ?? 0) > 0),
  };
}
