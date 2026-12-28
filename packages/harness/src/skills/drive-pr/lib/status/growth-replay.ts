/**
 * The growth replay: the distribution of change growth over a window of merged
 * pull requests, with denominators and coverage, and how growth relates to
 * rounds spent and to post-merge repair.
 *
 * Pure over the records it is given, so the thresholds are declared first in
 * its output and every share carries its denominator. A park on growth alone
 * stays off: this report measures whether growth would be a sound third kind
 * of the structural-churn brake, and it is marked future until that result is
 * read (`--json` carries `growthPark: "future"`).
 */
import type { GrowthSettings } from "./growth.ts";

/** Declared growth-line buckets, in order; the first is zero. */
const GROWTH_BUCKETS = [
  { id: "0", from: 0, through: 0 },
  { id: "1-49", from: 1, through: 49 },
  { id: "50-199", from: 50, through: 199 },
  { id: "200-499", from: 200, through: 499 },
  { id: "500+", from: 500, through: null },
] as const;

export interface GrowthReplayRecord {
  pr: number;
  /** Whether growth could be measured for this pull request. */
  measured: boolean;
  /** Grown non-test lines, test lines separately. */
  grownLines: number;
  testLines: number;
  grownFiles: number;
  /** Bot-reviewed heads (rounds spent). */
  rounds: number;
  /** Whether the growth signal would raise at this pull request's figures. */
  signalRaised: boolean;
  /** A later revert in the window names this pull request; `null` unmeasured. */
  postMergeRepair: boolean | null;
}

export interface BucketCount {
  id: string;
  count: number;
  /** Count over measured pull requests; `null` when none was measured. */
  share: number | null;
}

export interface GrowthReplayCohort {
  /** Inclusive start date (`YYYY-MM-DD`). */
  since: string;
  /** Exclusive end date (`YYYY-MM-DD`, matching `--until`). */
  until: string;
  days: number;
  limit: number;
  /** Whether the window held more than `limit` merged pull requests. */
  capped: boolean;
}

export interface GrowthReplaySummary {
  thresholds: GrowthSettings;
  cohort: GrowthReplayCohort | null;
  sampled: number;
  measured: number;
  unmeasured: number;
  growthCoverage: number | null;
  buckets: BucketCount[];
  testOnly: number;
  signalRaised: number;
  signalShare: number | null;
  medianGrownLines: number | null;
  p90GrownLines: number | null;
  roundsMedianRaised: number | null;
  roundsMedianOther: number | null;
  repairMeasured: number;
  repairCoverage: number | null;
  repairCount: number;
  repairShare: number | null;
  repairRaised: { count: number; total: number; share: number | null };
  repairOther: { count: number; total: number; share: number | null };
  growthPark: "future";
}

function share(n: number, d: number): number | null {
  return d === 0 ? null : n / d;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] as number;
}

function growthBucketOf(lines: number): string {
  for (const bucket of GROWTH_BUCKETS) {
    if (lines < bucket.from) continue;
    if (bucket.through === null || lines <= bucket.through) return bucket.id;
  }
  return GROWTH_BUCKETS[GROWTH_BUCKETS.length - 1]?.id ?? "500+";
}

export function aggregateGrowthReplay(
  records: readonly GrowthReplayRecord[],
): GrowthReplaySummary {
  const measured = records.filter((r) => r.measured);
  const bucketCounts = new Map<string, number>();
  for (const bucket of GROWTH_BUCKETS) bucketCounts.set(bucket.id, 0);
  for (const record of measured)
    bucketCounts.set(
      growthBucketOf(record.grownLines),
      (bucketCounts.get(growthBucketOf(record.grownLines)) ?? 0) + 1,
    );
  const raised = measured.filter((r) => r.signalRaised);
  const other = measured.filter((r) => !r.signalRaised);
  const repairMeasuredRecords = records.filter(
    (r) => r.postMergeRepair !== null,
  );
  const repairCount = repairMeasuredRecords.filter(
    (r) => r.postMergeRepair === true,
  ).length;
  const repairIn = (rows: readonly GrowthReplayRecord[]) => {
    const withRepair = rows.filter((r) => r.postMergeRepair !== null);
    const count = withRepair.filter((r) => r.postMergeRepair === true).length;
    return {
      count,
      total: withRepair.length,
      share: share(count, withRepair.length),
    };
  };
  return {
    thresholds: { rounds: 0, ratio: 0, floorLines: 0 },
    cohort: null,
    sampled: records.length,
    measured: measured.length,
    unmeasured: records.length - measured.length,
    growthCoverage: share(measured.length, records.length),
    buckets: GROWTH_BUCKETS.map((bucket) => {
      const count = bucketCounts.get(bucket.id) ?? 0;
      return { id: bucket.id, count, share: share(count, measured.length) };
    }),
    testOnly: measured.filter((r) => r.grownLines === 0 && r.testLines > 0)
      .length,
    signalRaised: raised.length,
    signalShare: share(raised.length, measured.length),
    medianGrownLines: median(measured.map((r) => r.grownLines)),
    p90GrownLines: percentile(
      measured.map((r) => r.grownLines),
      0.9,
    ),
    roundsMedianRaised: median(raised.map((r) => r.rounds)),
    roundsMedianOther: median(other.map((r) => r.rounds)),
    repairMeasured: repairMeasuredRecords.length,
    repairCoverage: share(repairMeasuredRecords.length, records.length),
    repairCount,
    repairShare: share(repairCount, repairMeasuredRecords.length),
    repairRaised: repairIn(raised),
    repairOther: repairIn(other),
    growthPark: "future",
  };
}

/** Fill in the thresholds and optional cohort metadata the summary was measured against. */
export function withThresholds(
  summary: GrowthReplaySummary,
  thresholds: GrowthSettings,
  cohort: GrowthReplayCohort | null = null,
): GrowthReplaySummary {
  return { ...summary, thresholds, cohort };
}

function pct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function num(value: number | null): string {
  return value === null
    ? "n/a"
    : Number.isInteger(value)
      ? String(value)
      : value.toFixed(1);
}

export function renderGrowthReplay(summary: GrowthReplaySummary): string {
  const t = summary.thresholds;
  const c = summary.cohort;
  const cohortLine =
    c === null
      ? []
      : [
          `window      ${c.since}..${c.until} (${c.days}d, limit ${c.limit}${c.capped ? ", CAPPED — oldest not sampled" : ""})`,
        ];
  const lines = [
    "── change growth replay ──",
    `thresholds first: rounds >= ${t.rounds}, ratio >= ${t.ratio}, floor >= ${t.floorLines} grown other lines`,
    ...cohortLine,
    `sample      ${summary.sampled} merged pull request(s); growth measured ${summary.measured}, unmeasured ${summary.unmeasured} (coverage ${pct(summary.growthCoverage)})`,
    `growth      median ${num(summary.medianGrownLines)} non-test lines, p90 ${num(summary.p90GrownLines)}`,
    `signal      raised on ${summary.signalRaised}/${summary.measured} measured (${pct(summary.signalShare)})`,
    "distribution of grown non-test lines (measured denominator):",
    ...summary.buckets.map(
      (b) =>
        `  ${b.id.padEnd(8)} ${String(b.count).padStart(4)}  ${pct(b.share)}`,
    ),
    `test-only   ${summary.testOnly}/${summary.measured} measured grew only tests (wanted behaviour, never signaled)`,
    `rounds      median rounds spent: raised ${num(summary.roundsMedianRaised)} (n=${summary.signalRaised}), other ${num(summary.roundsMedianOther)} (n=${summary.measured - summary.signalRaised})`,
    `repair      post-merge repair measured on ${summary.repairMeasured}/${summary.sampled} (coverage ${pct(summary.repairCoverage)}): ${summary.repairCount} repaired (${pct(summary.repairShare)})`,
    `            raised ${summary.repairRaised.count}/${summary.repairRaised.total} (${pct(summary.repairRaised.share)}), other ${summary.repairOther.count}/${summary.repairOther.total} (${pct(summary.repairOther.share)})`,
    `growth park  future: this replay is the measurement; growth is not a third structural-churn brake kind in this release`,
  ];
  return `${lines.join("\n")}\n`;
}
