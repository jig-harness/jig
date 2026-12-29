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

const COMPACT_MIN_HEAD = 1024;

interface MetricBucket {
  items: KeptSample[];
  head: number;
  monotonic: boolean;
  latestCache: {
    scanned: number;
    byKey: Map<string, { index: number; sample: KeptSample }>;
  } | null;
}

function labelKey(labels: KeptSample["labels"]): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  if (entries.length === 1) {
    const [k, v] = entries[0] as [string, string];
    return `${k}\0${v}`;
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

/** First index in `[head, items.length)` whose `at >= since` (assumes `monotonic`). */
function lowerBound(
  items: readonly KeptSample[],
  head: number,
  since: number,
): number {
  let lo = head;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((items[mid] as KeptSample).at < since) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function cacheValid(
  cache: MetricBucket["latestCache"],
  head: number,
  length: number,
): cache is NonNullable<MetricBucket["latestCache"]> {
  if (cache === null || cache.scanned < head || cache.scanned > length)
    return false;
  for (const entry of cache.byKey.values()) {
    if (entry.index < head) return false;
  }
  return true;
}

function syncLatestCache(
  bucket: MetricBucket,
): Map<string, { index: number; sample: KeptSample }> {
  const { items, head } = bucket;
  const cache = cacheValid(bucket.latestCache, head, items.length)
    ? bucket.latestCache
    : {
        scanned: head,
        byKey: new Map<string, { index: number; sample: KeptSample }>(),
      };
  bucket.latestCache = cache;
  for (let i = cache.scanned; i < items.length; i++) {
    const sample = items[i] as KeptSample;
    const key = labelKey(sample.labels);
    const held = cache.byKey.get(key);
    if (held === undefined || held.sample.at <= sample.at)
      cache.byKey.set(key, { index: i, sample });
  }
  cache.scanned = items.length;
  return cache.byKey;
}

export function metricWindows(now: () => number): MetricWindows {
  const kept = new Map<string, MetricBucket>();
  const trim = (bucket: MetricBucket) => {
    const { items } = bucket;
    const oldest = now() - KEEP_MS;
    while (bucket.head < items.length && (items[bucket.head]?.at ?? 0) < oldest)
      bucket.head++;
    if (items.length - bucket.head > MOST_SAMPLES)
      bucket.head = items.length - MOST_SAMPLES;
    if (bucket.head >= COMPACT_MIN_HEAD && bucket.head * 2 >= items.length) {
      bucket.items = items.slice(bucket.head);
      bucket.head = 0;
      bucket.latestCache = null;
    }
  };
  const startOf = (bucket: MetricBucket, since: number): number =>
    bucket.monotonic
      ? lowerBound(bucket.items, bucket.head, since)
      : bucket.head;
  const values = (name: string, since: number, filter?: LabelFilter) => {
    const bucket = kept.get(name);
    if (bucket === undefined) return [];
    const { items } = bucket;
    const out: number[] = [];
    for (let i = startOf(bucket, since); i < items.length; i++) {
      const sample = items[i] as KeptSample;
      if (sample.at >= since && matches(sample.labels, filter))
        out.push(sample.value);
    }
    return out;
  };
  return {
    record: (sample) => {
      if (!Number.isFinite(sample.value)) return;
      let bucket = kept.get(sample.name);
      if (bucket === undefined) {
        bucket = { items: [], head: 0, monotonic: true, latestCache: null };
        kept.set(sample.name, bucket);
      }
      if (
        bucket.monotonic &&
        bucket.items.length > bucket.head &&
        sample.at < (bucket.items[bucket.items.length - 1] as KeptSample).at
      )
        bucket.monotonic = false;
      bucket.items.push({
        at: sample.at,
        value: sample.value,
        labels: sample.labels,
      });
      trim(bucket);
    },
    values,
    sum: (name, since, filter) => {
      const bucket = kept.get(name);
      if (bucket === undefined) return 0;
      const { items } = bucket;
      let total = 0;
      for (let i = startOf(bucket, since); i < items.length; i++) {
        const sample = items[i] as KeptSample;
        if (sample.at >= since && matches(sample.labels, filter))
          total += sample.value;
      }
      return total;
    },
    percentile: (name, since, p, filter) =>
      percentile(values(name, since, filter), p),
    latest: (name, filter) => {
      const bucket = kept.get(name);
      if (bucket === undefined) return [];
      const out: KeptSample[] = [];
      for (const { sample } of syncLatestCache(bucket).values())
        if (matches(sample.labels, filter)) out.push(sample);
      return out;
    },
    names: () => {
      const out: string[] = [];
      for (const [name, bucket] of kept)
        if (bucket.items.length > bucket.head) out.push(name);
      return out;
    },
  };
}
