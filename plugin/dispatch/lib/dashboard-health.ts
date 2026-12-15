/**
 * Pure, portable server-side Health aggregation (`DashboardHealthSummary`),
 * derived strictly from governed host snapshots and outcome log records with
 * zero live forge or tracker calls (ADR-0021).
 *
 * Invariants:
 * - Stale hosts (or hosts without current capacity readings) are excluded from
 *   combined current capacity totals and set `partialCoverage: true`.
 * - Completed merges are deduplicated by `(repository, pr)` (case-insensitive)
 *   so multi-host or repeated reports never double-count a merge.
 * - Cycle-time medians are computed from pooled raw samples across all
 *   included deduplicated merges (never medians of medians).
 * - Machine and fleet resource details are exposed only when
 *   `fleetResourcesVisible` is true (owner scope).
 */
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type {
  DashboardHealthSummary,
  HealthDailyBucket,
  HostHealthCapacity,
  HostHealthResources,
  HostHealthSummary,
} from "./dashboard-relay-contract.ts";
import type { EndedRow, LogRow } from "./log.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const DEFAULT_WINDOW_DAYS = 14;

/** One host's health & optional capacity/resource inputs to Health aggregation. */
export interface HealthHostInput {
  readonly host: string;
  readonly name: string;
  readonly health: "green" | "stale";
  readonly lastReportAt: string | null;
  readonly repositories: readonly string[];
  /** Current slot occupancy for this host, when reported; `null` when unavailable. */
  readonly capacity?: HostHealthCapacity | null;
  /** Current load gauges for this host, when reported; `null` when unavailable. */
  readonly resources?: HostHealthResources | null;
}

/** Optional explicit merge sample (or derived from `EndedRow` log rows). */
export interface HealthMergeRecord {
  readonly repo: string;
  readonly pr: number;
  readonly mergedAt: string;
  /** Raw cycle-time duration in milliseconds; `null` when unknown. */
  readonly cycleTimeMs: number | null;
  readonly host?: string;
}

/** Inputs to `aggregateHealthSummary`. */
export interface HealthAggregationInput {
  readonly nowMs: number;
  readonly windowDays?: number;
  /** Whether machine/fleet resource visibility is granted to the viewer. */
  readonly fleetResourcesVisible: boolean;
  readonly hosts: readonly HealthHostInput[];
  /** Governed outcome log rows (already viewer-filtered when applicable). */
  readonly outcomes?: readonly LogRow[];
  /** Optional explicit completed merge records (deduplicated alongside outcome rows). */
  readonly merges?: readonly HealthMergeRecord[];
}

/** Exact median of raw numeric samples; `null` when empty. */
export function pooledMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const lo = sorted[(sorted.length - 1) >> 1] as number;
  const hi = sorted[sorted.length >> 1] as number;
  return (lo + hi) / 2;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function utcDayOf(ms: number): string {
  return isoFromMs(ms).slice(0, 10);
}

function prNumberOf(target: string): number | null {
  const match = /^PR #(\d+)$/u.exec(target.trim());
  if (match === null) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function isEndedRow(row: LogRow): row is EndedRow {
  return row.kind === "ended";
}

function isStalledRow(row: LogRow): boolean {
  if (row.kind === "ended") {
    return row.class === "stalled";
  }
  return row.event === "stalled" || row.class === "stalled";
}

function reportAgeMs(
  lastReportAt: string | null,
  nowMs: number,
): number | null {
  if (lastReportAt === null) return null;
  const ms = parseMs(lastReportAt);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, nowMs - ms);
}

function validCapacity(
  cap: HostHealthCapacity | null | undefined,
): HostHealthCapacity | null {
  if (cap == null) return null;
  if (
    cap.busySlots === null ||
    cap.totalSlots === null ||
    !Number.isFinite(cap.busySlots) ||
    !Number.isFinite(cap.totalSlots) ||
    cap.busySlots < 0 ||
    cap.totalSlots < 0
  )
    return null;
  return {
    busySlots: cap.busySlots,
    totalSlots: cap.totalSlots,
    occupancy:
      cap.totalSlots > 0 ? round2(cap.busySlots / cap.totalSlots) : null,
  };
}

function summarizeHosts(
  hosts: readonly HealthHostInput[],
  nowMs: number,
  fleetResourcesVisible: boolean,
): {
  summaries: HostHealthSummary[];
  capacity: DashboardHealthSummary["capacity"];
} {
  const summaries: HostHealthSummary[] = [];
  const includedHosts: string[] = [];
  const excludedStaleHosts: string[] = [];
  let busyTotal = 0;
  let slotsTotal = 0;
  let partialCoverage = false;

  const sorted = [...hosts].sort(
    (a, b) => a.name.localeCompare(b.name) || a.host.localeCompare(b.host),
  );

  for (const h of sorted) {
    const cap = h.health === "green" ? validCapacity(h.capacity) : null;
    const includedInCapacity = h.health === "green" && cap !== null;
    if (includedInCapacity) {
      includedHosts.push(h.host);
      busyTotal += cap.busySlots ?? 0;
      slotsTotal += cap.totalSlots ?? 0;
    } else {
      excludedStaleHosts.push(h.host);
      partialCoverage = true;
    }

    summaries.push({
      host: h.host,
      name: h.name,
      health: h.health,
      reportAgeMs: reportAgeMs(h.lastReportAt, nowMs),
      lastReportAt: h.lastReportAt,
      repositories: [...h.repositories].sort((a, b) => a.localeCompare(b)),
      includedInCapacity,
      ...(fleetResourcesVisible && includedInCapacity && cap !== null
        ? { capacity: cap }
        : {}),
      ...(fleetResourcesVisible && h.resources != null
        ? { resources: h.resources }
        : {}),
    });
  }

  if (!fleetResourcesVisible) {
    return { summaries, capacity: null };
  }

  const hasIncluded = includedHosts.length > 0;
  return {
    summaries,
    capacity: {
      busySlots: hasIncluded ? busyTotal : null,
      totalSlots: hasIncluded ? slotsTotal : null,
      occupancy:
        hasIncluded && slotsTotal > 0 ? round2(busyTotal / slotsTotal) : null,
      includedHosts,
      excludedStaleHosts,
      partialCoverage,
    },
  };
}

interface DedupedMerge {
  readonly key: string;
  readonly day: string;
  readonly mergedAtMs: number;
  readonly cycleTimeMs: number | null;
}

function collectDedupedMerges(
  outcomes: readonly LogRow[],
  explicitMerges: readonly HealthMergeRecord[],
  fromMs: number,
  toMs: number,
): DedupedMerge[] {
  const byKey = new Map<string, DedupedMerge>();

  const consider = (
    repo: string,
    pr: number,
    atIso: string,
    cycleTimeMs: number | null,
  ) => {
    const atMs = parseMs(atIso);
    if (!Number.isFinite(atMs) || atMs < fromMs || atMs > toMs) return;
    const key = `${repo.trim().toLowerCase()}#${pr}`;
    const validCycle =
      cycleTimeMs !== null && Number.isFinite(cycleTimeMs) && cycleTimeMs >= 0
        ? cycleTimeMs
        : null;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        key,
        day: utcDayOf(atMs),
        mergedAtMs: atMs,
        cycleTimeMs: validCycle,
      });
      return;
    }
    // Prefer an observation with a known cycle-time sample, else earliest timestamp.
    if (
      (existing.cycleTimeMs === null && validCycle !== null) ||
      (validCycle !== null &&
        existing.cycleTimeMs !== null &&
        atMs < existing.mergedAtMs)
    ) {
      byKey.set(key, {
        key,
        day: utcDayOf(atMs),
        mergedAtMs: atMs,
        cycleTimeMs: validCycle,
      });
    }
  };

  for (const merge of explicitMerges) {
    if (Number.isSafeInteger(merge.pr) && merge.pr > 0) {
      consider(merge.repo, merge.pr, merge.mergedAt, merge.cycleTimeMs);
    }
  }

  for (const row of outcomes) {
    if (!isEndedRow(row) || row.class !== "merged") continue;
    const pr = prNumberOf(row.target);
    if (pr === null) continue;
    consider(row.repo, pr, row.at, row.durationMs ?? null);
  }

  return [...byKey.values()];
}

/**
 * Aggregate Health metrics across hosts and outcome log rows, enforcing:
 * - stale-host capacity exclusion with `partialCoverage`
 * - `(repo, pr)` merge deduplication
 * - pooled raw cycle-time medians (never median of medians)
 * - owner-scoped visibility for machine/fleet resources
 */
export function aggregateHealthSummary(
  input: HealthAggregationInput,
): DashboardHealthSummary {
  const windowDays = Math.max(
    1,
    Math.floor(input.windowDays ?? DEFAULT_WINDOW_DAYS),
  );
  const endDayMs = parseMs(`${utcDayOf(input.nowMs)}T00:00:00.000Z`);
  const startDayMs = endDayMs - (windowDays - 1) * DAY_MS;
  const fromMs = startDayMs;
  const toMs = input.nowMs;

  const { summaries: hosts, capacity } = summarizeHosts(
    input.hosts,
    input.nowMs,
    input.fleetResourcesVisible,
  );

  const outcomes = input.outcomes ?? [];
  const explicitMerges = input.merges ?? [];
  const dedupedMerges = collectDedupedMerges(
    outcomes,
    explicitMerges,
    fromMs,
    toMs,
  );

  const dayMap = new Map<
    string,
    {
      merges: number;
      cycleSamples: number[];
      stalled: number;
      occupancyMs: number;
    }
  >();
  const dayOrder: string[] = [];
  for (let i = 0; i < windowDays; i++) {
    const day = utcDayOf(startDayMs + i * DAY_MS);
    dayOrder.push(day);
    dayMap.set(day, {
      merges: 0,
      cycleSamples: [],
      stalled: 0,
      occupancyMs: 0,
    });
  }

  const allCycleSamples: number[] = [];
  for (const merge of dedupedMerges) {
    const bucket = dayMap.get(merge.day);
    if (bucket !== undefined) {
      bucket.merges += 1;
      if (merge.cycleTimeMs !== null)
        bucket.cycleSamples.push(merge.cycleTimeMs);
    }
    if (merge.cycleTimeMs !== null) allCycleSamples.push(merge.cycleTimeMs);
  }

  let totalStalled = 0;
  let totalOccupancyMs = 0;
  for (const row of outcomes) {
    const atMs = parseMs(row.at);
    if (!Number.isFinite(atMs) || atMs < fromMs || atMs > toMs) continue;
    const bucket = dayMap.get(utcDayOf(atMs));
    if (isStalledRow(row)) {
      totalStalled += 1;
      if (bucket !== undefined) bucket.stalled += 1;
    }
    if (
      isEndedRow(row) &&
      typeof row.durationMs === "number" &&
      row.durationMs > 0
    ) {
      totalOccupancyMs += row.durationMs;
      if (bucket !== undefined) bucket.occupancyMs += row.durationMs;
    }
  }

  const series: HealthDailyBucket[] = dayOrder.map((day) => {
    const bucket = dayMap.get(day) ?? {
      merges: 0,
      cycleSamples: [],
      stalled: 0,
      occupancyMs: 0,
    };
    return {
      day,
      merges: bucket.merges,
      medianCycleMs: pooledMedian(bucket.cycleSamples),
      cycleSamples: bucket.cycleSamples.length,
      stalled: bucket.stalled,
      occupancyHours: round2(bucket.occupancyMs / HOUR_MS),
    };
  });

  return {
    generatedAt: isoFromMs(input.nowMs),
    windowDays,
    capacity,
    merges: {
      total: dedupedMerges.length,
      medianCycleMs: pooledMedian(allCycleSamples),
      cycleSampleCount: allCycleSamples.length,
    },
    stalled: totalStalled,
    occupancyHours: round2(totalOccupancyMs / HOUR_MS),
    series,
    hosts,
    fleetResourcesVisible: input.fleetResourcesVisible,
  };
}
