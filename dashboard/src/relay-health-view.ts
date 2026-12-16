/**
 * Pure Relay Health view model: aggregates outcomes (deduplicated merges by
 * repository and PR, pooled cycle-time median, stalled work counts, session
 * occupancy hours) alongside host capacity and hub health across selectable
 * 7d/14d ranges and the host display filter.
 *
 * Invariants:
 * - Stale host capacity is excluded from combined totals and clearly flagged
 *   as partial coverage (or stale report when every visible host is stale).
 * - Multi-day sub-ranges never compute a median of daily medians.
 * - Non-owner viewers (`fleetResourcesVisible === false` or `viewer-refused`)
 *   never receive machine/fleet capacity or host resource telemetry.
 */
import type {
  DashboardHealthSummary,
  HealthDailyBucket,
  HostHealthSummary,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { ago } from "./format.ts";
import { ALL_HOSTS, type HostScope } from "./host-filter.ts";
import { observationMs } from "./relay-model.ts";
import type { Clock } from "./view.ts";

export const HEALTH_RANGES = [7, 14] as const;

export type HealthRangeDays = (typeof HEALTH_RANGES)[number];

export interface CapacitySlotPip {
  host: string;
  hostName: string;
  used: boolean;
  groupStart: boolean;
  index: number;
}

export interface RelayHealthHostRow {
  host: string;
  name: string;
  health: "green" | "stale";
  reportAgeLabel: string;
  repositories: string[];
  includedInCapacity: boolean;
  busySlots: number | null;
  totalSlots: number | null;
  occupancy: number | null;
  capacityLabel: string | null;
  loadLabel: string | null;
  staleNote: string | null;
  active: boolean;
}

export interface RelayHealthCapacitySummary {
  busySlots: number | null;
  totalSlots: number | null;
  occupancy: number | null;
  occupancyLabel: string;
  unknown: boolean;
  includedHosts: string[];
  excludedStaleHosts: string[];
  partialCoverage: boolean;
}

export interface RelayHealthCoverage {
  kind: "current" | "partial" | "stale" | "none";
  badge: string;
  detail: string;
  hostScopedHistoryNote: string | null;
}

export interface RelayHealthCycleDisplay {
  medianMs: number | null;
  label: string;
  samples: number;
  fullWindowMedianMs: number | null;
  fullWindowSamples: number;
  note: string;
}

export interface RelayHealthViewModel {
  hasHealthSummary: boolean;
  fleetResourcesVisible: boolean;
  rangeDays: HealthRangeDays;
  windowDays: number;
  generatedAt: string | null;
  coverage: RelayHealthCoverage;
  capacity: RelayHealthCapacitySummary | null;
  hosts: RelayHealthHostRow[];
  mergesTotal: number;
  cycleDisplay: RelayHealthCycleDisplay;
  stalledTotal: number;
  occupancyHoursTotal: number;
  series: HealthDailyBucket[];
  maxDailyMerges: number;
}

/** Formats a cycle-time duration in ms into a compact human label. */
export function formatCycleTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "No samples";
  if (ms < 60_000) return "<1m";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 48) return remMin === 0 ? `${hours}h` : `${hours}h ${remMin}m`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours === 0 ? `${days}d` : `${days}d ${remHours}h`;
}

/** Formats a report age from either server `reportAgeMs` or `lastReportAt`. */
function formatReportAge(host: HostHealthSummary, nowMs: number): string {
  const parsed = observationMs(host.lastReportAt);
  if (parsed !== null) return ago(parsed, nowMs);
  if (host.reportAgeMs !== null && Number.isFinite(host.reportAgeMs))
    return ago(nowMs - Math.max(0, host.reportAgeMs), nowMs);
  return "No report";
}

/**
 * Builds grouped slot pips across fresh capacity-included hosts only.
 * Stale hosts and non-owner rows produce zero pips so stale counts never
 * enter the visual capacity meter.
 */
export function capacitySlots(
  hosts: readonly Pick<
    RelayHealthHostRow,
    "host" | "name" | "includedInCapacity" | "busySlots" | "totalSlots"
  >[],
): CapacitySlotPip[] {
  const pips: CapacitySlotPip[] = [];
  let hostGroupIndex = 0;
  for (const h of hosts) {
    if (
      !h.includedInCapacity ||
      h.busySlots === null ||
      h.totalSlots === null ||
      h.totalSlots <= 0
    ) {
      continue;
    }
    const usedCount = Math.max(0, Math.min(h.busySlots, h.totalSlots));
    for (let i = 0; i < h.totalSlots; i += 1) {
      pips.push({
        host: h.host,
        hostName: h.name,
        used: i < usedCount,
        groupStart: hostGroupIndex > 0 && i === 0,
        index: i,
      });
    }
    hostGroupIndex += 1;
  }
  return pips;
}

function loadLabelOf(
  host: HostHealthSummary,
  fleetResourcesVisible: boolean,
): string | null {
  if (!fleetResourcesVisible || host.resources?.loadFactor == null) return null;
  const pct = Math.round(host.resources.loadFactor * 100);
  return host.resources.binds
    ? `${pct}% load (${host.resources.binds})`
    : `${pct}% load`;
}

function toHostRow(
  host: HostHealthSummary,
  fleetResourcesVisible: boolean,
  hostScope: HostScope,
  nowMs: number,
): RelayHealthHostRow {
  const isFresh = host.health !== "stale" && host.includedInCapacity;
  const cap = fleetResourcesVisible && isFresh ? (host.capacity ?? null) : null;
  const busySlots = cap?.busySlots ?? null;
  const totalSlots = cap?.totalSlots ?? null;
  const capacityLabel =
    busySlots !== null && totalSlots !== null
      ? `${busySlots} / ${totalSlots} slots`
      : null;
  return {
    host: host.host,
    name: host.name || host.host,
    health: host.health,
    reportAgeLabel: formatReportAge(host, nowMs),
    repositories: host.repositories,
    includedInCapacity: isFresh,
    busySlots,
    totalSlots,
    occupancy: cap?.occupancy ?? null,
    capacityLabel,
    loadLabel: loadLabelOf(host, fleetResourcesVisible),
    staleNote:
      host.health === "stale"
        ? "Stale report — excluded from combined capacity"
        : null,
    active: hostScope !== ALL_HOSTS && hostScope === host.host,
  };
}

function fallbackHostsOf(line: LineSnapshot | null): HostHealthSummary[] {
  return (line?.hosts ?? []).map((h) => ({
    host: h.host,
    name: h.name || h.host,
    health: h.health,
    reportAgeMs: null,
    lastReportAt: h.lastReportAt,
    repositories: h.repositories,
    includedInCapacity: h.health !== "stale" && h.capacity !== undefined,
    ...(h.capacity === undefined
      ? {}
      : {
          capacity: {
            busySlots: h.capacity.busy,
            totalSlots: h.capacity.slots,
            occupancy:
              h.capacity.busy !== null &&
              h.capacity.slots !== null &&
              h.capacity.slots > 0
                ? h.capacity.busy / h.capacity.slots
                : null,
          },
        }),
  }));
}

function hostRowsOf(
  line: LineSnapshot | null,
  health: DashboardHealthSummary | undefined,
  fleetResourcesVisible: boolean,
  hostScope: HostScope,
  nowMs: number,
): RelayHealthHostRow[] {
  const sourceHosts = health?.hosts ?? fallbackHostsOf(line);
  return sourceHosts.map((host) =>
    toHostRow(host, fleetResourcesVisible, hostScope, nowMs),
  );
}

function emptyCapacitySummary(
  hosts: readonly RelayHealthHostRow[],
  staleHosts: readonly RelayHealthHostRow[],
  health: DashboardHealthSummary | undefined,
): RelayHealthCapacitySummary {
  if (hosts.length === 0 && health?.capacity != null) {
    const cap = health.capacity;
    const unknown = cap.busySlots === null || cap.totalSlots === null;
    return {
      busySlots: cap.busySlots,
      totalSlots: cap.totalSlots,
      occupancy: cap.occupancy,
      occupancyLabel: unknown
        ? "Unknown"
        : `${cap.busySlots} / ${cap.totalSlots} slots`,
      unknown,
      includedHosts: cap.includedHosts,
      excludedStaleHosts: cap.excludedStaleHosts,
      partialCoverage: cap.partialCoverage,
    };
  }
  return {
    busySlots: null,
    totalSlots: null,
    occupancy: null,
    occupancyLabel:
      staleHosts.length > 0 ? "Withheld (stale report)" : "No slot data",
    unknown: true,
    includedHosts: [],
    excludedStaleHosts: staleHosts.map((h) => h.name),
    partialCoverage: staleHosts.length > 0,
  };
}

function hasHostSlots(host: RelayHealthHostRow): boolean {
  return (
    host.health !== "stale" &&
    host.includedInCapacity &&
    host.busySlots !== null &&
    host.totalSlots !== null
  );
}

function buildCapacitySummary(
  hosts: readonly RelayHealthHostRow[],
  health: DashboardHealthSummary | undefined,
  fleetResourcesVisible: boolean,
): RelayHealthCapacitySummary | null {
  if (!fleetResourcesVisible) return null;
  const included = hosts.filter(hasHostSlots);
  const staleHosts = hosts.filter((h) => h.health === "stale");
  const unreportedFresh = hosts.filter(
    (h) => h.health !== "stale" && !hasHostSlots(h),
  );
  if (included.length === 0) {
    return emptyCapacitySummary(hosts, staleHosts, health);
  }
  const busySlots = included.reduce((sum, h) => sum + (h.busySlots ?? 0), 0);
  const totalSlots = included.reduce((sum, h) => sum + (h.totalSlots ?? 0), 0);
  const occupancy = totalSlots > 0 ? busySlots / totalSlots : null;
  const pct = occupancy === null ? "" : ` (${Math.round(occupancy * 100)}%)`;
  return {
    busySlots,
    totalSlots,
    occupancy,
    occupancyLabel: `${busySlots} / ${totalSlots} slots${pct}`,
    unknown: false,
    includedHosts: included.map((h) => h.name),
    excludedStaleHosts: staleHosts.map((h) => h.name),
    partialCoverage:
      staleHosts.length > 0 ||
      unreportedFresh.length > 0 ||
      (health?.capacity?.partialCoverage ?? false),
  };
}

function partialCoverageDetail(
  fresh: readonly RelayHealthHostRow[],
  stale: readonly RelayHealthHostRow[],
  capacity: RelayHealthCapacitySummary | null,
  fleetResourcesVisible: boolean,
): string {
  const freshNames = fresh.map((h) => h.name).join(", ");
  const staleNames = stale.map((h) => h.name).join(", ");
  if (stale.length === 0) {
    const includedNames = capacity?.includedHosts.join(", ") ?? freshNames;
    return `Combined capacity includes ${includedNames}; other fresh hosts have no slot readings.`;
  }
  if (
    fleetResourcesVisible &&
    capacity !== null &&
    capacity.includedHosts.length > 0
  ) {
    return `Combined capacity includes ${capacity.includedHosts.join(", ")}; excluded stale: ${staleNames}.`;
  }
  return `Fresh reports from ${freshNames}; stale reports from ${staleNames}.`;
}

function hostScopeHistoryNote(
  hosts: readonly RelayHealthHostRow[],
  hostScope: HostScope,
  sourceLine: LineSnapshot | null,
  fleetResourcesVisible: boolean,
): string | null {
  if (hostScope === ALL_HOSTS) return null;
  const name =
    hosts[0]?.name ??
    sourceLine?.hosts?.find((h) => h.host === hostScope)?.name ??
    hostScope;
  const scope = fleetResourcesVisible
    ? "live status and capacity"
    : "live status";
  return `Host filter shows ${scope} for ${name}. Daily outcome history aggregates all visible repositories.`;
}

function buildCoverage(
  hosts: readonly RelayHealthHostRow[],
  capacity: RelayHealthCapacitySummary | null,
  hostScope: HostScope,
  sourceLine: LineSnapshot | null,
  fleetResourcesVisible: boolean,
): RelayHealthCoverage {
  const hostScopedHistoryNote = hostScopeHistoryNote(
    hosts,
    hostScope,
    sourceLine,
    fleetResourcesVisible,
  );
  if (hosts.length === 0) {
    return {
      kind: "none",
      badge: "Single host",
      detail: "Standalone host view.",
      hostScopedHistoryNote,
    };
  }
  const fresh = hosts.filter((h) => h.health !== "stale");
  const stale = hosts.filter((h) => h.health === "stale");

  if (fresh.length === 0 && stale.length > 0) {
    const names = stale.map((h) => h.name).join(", ");
    const verb =
      stale.length === 1 ? "has a stale report" : "have stale reports";
    const suffix = fleetResourcesVisible
      ? "; capacity is withheld until a fresh report arrives."
      : "; waiting for a fresh report.";
    return {
      kind: "stale",
      badge: "Stale report",
      detail: `${names} ${verb}${suffix}`,
      hostScopedHistoryNote,
    };
  }
  const partialSlotCoverage =
    fleetResourcesVisible &&
    capacity?.partialCoverage === true &&
    capacity.includedHosts.length > 0;
  if (stale.length > 0 || partialSlotCoverage) {
    return {
      kind: "partial",
      badge: "Partial coverage",
      detail: partialCoverageDetail(
        fresh,
        stale,
        capacity,
        fleetResourcesVisible,
      ),
      hostScopedHistoryNote,
    };
  }
  return {
    kind: "current",
    badge: "Current",
    detail: `All ${hosts.length} visible ${hosts.length === 1 ? "host" : "hosts"} reporting freshly.`,
    hostScopedHistoryNote,
  };
}

function slicedCycleDisplay(
  series: readonly HealthDailyBucket[],
  fullWindowMedianMs: number | null,
  fullWindowSamples: number,
  windowDays: number,
): RelayHealthCycleDisplay {
  const sampledDays = series.filter(
    (b) => b.cycleSamples > 0 && b.medianCycleMs !== null,
  );
  const windowSamples = series.reduce((sum, b) => sum + b.cycleSamples, 0);

  if (sampledDays.length === 0) {
    return {
      medianMs: null,
      label: "No samples",
      samples: 0,
      fullWindowMedianMs,
      fullWindowSamples,
      note:
        fullWindowMedianMs === null
          ? "No cycle-time samples in this range."
          : `No samples in this slice (${windowDays}d pooled median: ${formatCycleTime(fullWindowMedianMs)}).`,
    };
  }

  // A single sampled day's median is already exact across that day's raw samples.
  if (sampledDays.length === 1 && sampledDays[0] !== undefined) {
    const only = sampledDays[0];
    return {
      medianMs: only.medianCycleMs,
      label: formatCycleTime(only.medianCycleMs),
      samples: only.cycleSamples,
      fullWindowMedianMs,
      fullWindowSamples,
      note: `From ${only.day} (${only.cycleSamples} ${only.cycleSamples === 1 ? "sample" : "samples"}).`,
    };
  }

  // Multiple sampled days inside a sub-slice: never take a median of medians.
  return {
    medianMs: null,
    label: "By day",
    samples: windowSamples,
    fullWindowMedianMs,
    fullWindowSamples,
    note:
      fullWindowMedianMs !== null
        ? `Pick a day for daily medians; ${windowDays}d pooled median is ${formatCycleTime(fullWindowMedianMs)} (${fullWindowSamples} samples).`
        : "Pick a day in the chart to read each day's pooled median.",
  };
}

function buildCycleDisplay(
  health: DashboardHealthSummary | undefined,
  series: readonly HealthDailyBucket[],
  isFullWindow: boolean,
): RelayHealthCycleDisplay {
  const fullWindowMedianMs = health?.merges.medianCycleMs ?? null;
  const fullWindowSamples = health?.merges.cycleSampleCount ?? 0;
  const windowDays = health?.windowDays ?? series.length;

  if (isFullWindow && health !== undefined) {
    return {
      medianMs: fullWindowMedianMs,
      label: formatCycleTime(fullWindowMedianMs),
      samples: fullWindowSamples,
      fullWindowMedianMs,
      fullWindowSamples,
      note:
        fullWindowSamples > 0
          ? `Pooled median across ${fullWindowSamples} deduplicated ${fullWindowSamples === 1 ? "merge" : "merges"} (${windowDays}d).`
          : `No cycle-time samples recorded in the last ${windowDays} days.`,
    };
  }

  return slicedCycleDisplay(
    series,
    fullWindowMedianMs,
    fullWindowSamples,
    windowDays,
  );
}

function windowMetrics(
  health: DashboardHealthSummary | undefined,
  rangeDays: HealthRangeDays,
) {
  const fullSeries = health?.series ?? [];
  const windowDays = health?.windowDays ?? rangeDays;
  const effectiveRangeDays: HealthRangeDays =
    health !== undefined && rangeDays > windowDays && windowDays <= 7
      ? 7
      : rangeDays;
  const series = fullSeries.slice(-effectiveRangeDays);
  const isFullWindow =
    health !== undefined &&
    series.length === fullSeries.length &&
    effectiveRangeDays >= windowDays;
  const full = isFullWindow && health !== undefined;
  return {
    windowDays,
    effectiveRangeDays,
    series,
    isFullWindow,
    mergesTotal: full
      ? health.merges.total
      : series.reduce((sum, b) => sum + b.merges, 0),
    stalledTotal: full
      ? health.stalled
      : series.reduce((sum, b) => sum + b.stalled, 0),
    occupancyHoursTotal: full
      ? health.occupancyHours
      : Math.round(series.reduce((sum, b) => sum + b.occupancyHours, 0) * 100) /
        100,
    maxDailyMerges: series.reduce((max, b) => Math.max(max, b.merges), 0),
  };
}

/** Projects the host-scoped snapshot into the Relay Health view model. */
export function relayHealthView(input: {
  line: LineSnapshot | null;
  sourceLine: LineSnapshot | null;
  hostScope: HostScope;
  rangeDays: HealthRangeDays;
  clock: Clock;
  capacityFailureCode: string | null;
}): RelayHealthViewModel {
  const { line, sourceLine, hostScope, rangeDays, clock, capacityFailureCode } =
    input;
  const health = line?.health;
  const fleetResourcesVisible =
    capacityFailureCode !== "viewer-refused" &&
    health?.fleetResourcesVisible !== false &&
    sourceLine?.health?.fleetResourcesVisible !== false;

  const metrics = windowMetrics(health, rangeDays);
  const hosts = hostRowsOf(
    line,
    health,
    fleetResourcesVisible,
    hostScope,
    clock.nowMs,
  );
  const capacity = buildCapacitySummary(hosts, health, fleetResourcesVisible);
  const coverage = buildCoverage(
    hosts,
    capacity,
    hostScope,
    sourceLine,
    fleetResourcesVisible,
  );
  const cycleDisplay = buildCycleDisplay(
    health,
    metrics.series,
    metrics.isFullWindow,
  );

  return {
    hasHealthSummary: health !== undefined,
    fleetResourcesVisible,
    rangeDays: metrics.effectiveRangeDays,
    windowDays: metrics.windowDays,
    generatedAt: health?.generatedAt ?? null,
    coverage,
    capacity,
    hosts,
    mergesTotal: metrics.mergesTotal,
    cycleDisplay,
    stalledTotal: metrics.stalledTotal,
    occupancyHoursTotal: metrics.occupancyHoursTotal,
    series: metrics.series,
    maxDailyMerges: metrics.maxDailyMerges,
  };
}
