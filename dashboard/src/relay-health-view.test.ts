import { describe, expect, it } from "bun:test";
import type {
  DashboardHealthSummary,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { fixture } from "../fixtures.ts";
import { ALL_HOSTS, filterLineByHost } from "./host-filter.ts";
import {
  capacitySlots,
  formatCycleTime,
  relayHealthView,
} from "./relay-health-view.ts";
import type { Clock } from "./view.ts";

const CLOCK: Clock = {
  nowMs: Date.parse("2026-12-15T14:32:00.000Z"),
  timeZone: "UTC",
};

function healthSummary(fleetResourcesVisible = true): DashboardHealthSummary {
  const series = Array.from({ length: 14 }, (_, i) => {
    const day = `2026-12-${String(i + 2).padStart(2, "0")}`;
    return {
      day,
      merges: i < 7 ? 2 : 4,
      medianCycleMs: i < 7 ? 3_600_000 : 5_400_000,
      cycleSamples: i < 7 ? 2 : 4,
      stalled: i % 3 === 0 ? 1 : 0,
      occupancyHours: i < 7 ? 5 : 8.5,
    };
  });
  return {
    generatedAt: "2026-12-15T14:32:00.000Z",
    windowDays: 14,
    capacity: fleetResourcesVisible
      ? {
          busySlots: 6,
          totalSlots: 10,
          occupancy: 0.6,
          includedHosts: ["host-cedar", "host-elm"],
          excludedStaleHosts: ["host-pine"],
          partialCoverage: true,
        }
      : null,
    merges: {
      total: 42,
      medianCycleMs: 4_860_000, // 1h 21m pooled raw median across all 42 merges
      cycleSampleCount: 42,
    },
    stalled: 5,
    occupancyHours: 94.5,
    series,
    hosts: [
      {
        host: "host-cedar",
        name: "Cedar",
        health: "green",
        reportAgeMs: 14_000,
        lastReportAt: "2026-12-15T14:31:46.000Z",
        repositories: ["acme/one", "acme/two"],
        includedInCapacity: true,
        ...(fleetResourcesVisible
          ? { capacity: { busySlots: 4, totalSlots: 6, occupancy: 0.67 } }
          : {}),
      },
      {
        host: "host-elm",
        name: "Elm",
        health: "green",
        reportAgeMs: 8_000,
        lastReportAt: "2026-12-15T14:31:52.000Z",
        repositories: ["acme/one"],
        includedInCapacity: true,
        ...(fleetResourcesVisible
          ? { capacity: { busySlots: 2, totalSlots: 4, occupancy: 0.5 } }
          : {}),
      },
      {
        host: "host-pine",
        name: "Pine",
        health: "stale",
        reportAgeMs: 1_920_000,
        lastReportAt: "2026-12-15T14:00:00.000Z",
        repositories: ["acme/two"],
        includedInCapacity: false,
      },
    ],
    fleetResourcesVisible,
  };
}

function lineWithHealth(fleetResourcesVisible = true): LineSnapshot {
  const base = fixture("quiet").line as LineSnapshot;
  const health = healthSummary(fleetResourcesVisible);
  return {
    ...base,
    accounts: fleetResourcesVisible ? base.accounts : [],
    hosts: health.hosts.map((h) => ({
      host: h.host,
      name: h.name,
      incarnation: "inc-1",
      version: "0.435.0",
      repositories: h.repositories,
      lastReportAt: h.lastReportAt,
      health: h.health,
      ...(h.capacity === undefined
        ? {}
        : {
            capacity: {
              busy: h.capacity.busySlots,
              slots: h.capacity.totalSlots,
            },
          }),
    })),
    health,
  };
}

describe("Relay Health view model", () => {
  it("excludes stale host capacity from combined totals, flags partial coverage, and builds grouped slot pips", () => {
    const source = lineWithHealth(true);
    const model = relayHealthView({
      line: source,
      sourceLine: source,
      hostScope: ALL_HOSTS,
      rangeDays: 14,
      clock: CLOCK,
      capacityFailureCode: null,
    });

    expect(model.fleetResourcesVisible).toBe(true);
    expect(model.coverage.kind).toBe("partial");
    expect(model.coverage.badge).toBe("Partial coverage");
    expect(model.coverage.detail).toContain("Cedar");
    expect(model.coverage.detail).toContain("Elm");
    expect(model.coverage.detail).toContain("Pine");

    expect(model.capacity).not.toBeNull();
    expect(model.capacity?.busySlots).toBe(6);
    expect(model.capacity?.totalSlots).toBe(10);
    expect(model.capacity?.unknown).toBe(false);
    expect(model.capacity?.excludedStaleHosts).toEqual(["Pine"]);

    const pips = capacitySlots(model.hosts);
    expect(pips).toHaveLength(10);
    expect(pips.filter((p) => p.used)).toHaveLength(6);
    expect(pips.filter((p) => p.groupStart)).toHaveLength(1);
    expect(pips.some((p) => p.host === "host-pine")).toBe(false);

    // 14d full window shows exact server-pooled cycle-time median and deduplicated merge total.
    expect(model.mergesTotal).toBe(42);
    expect(model.cycleDisplay.medianMs).toBe(4_860_000);
    expect(model.cycleDisplay.label).toBe("1h 21m");
    expect(model.cycleDisplay.samples).toBe(42);
    expect(model.stalledTotal).toBe(5);
    expect(model.occupancyHoursTotal).toBe(94.5);
  });

  it("slices 7d range cleanly without computing a median of daily medians", () => {
    const source = lineWithHealth(true);
    const model = relayHealthView({
      line: source,
      sourceLine: source,
      hostScope: ALL_HOSTS,
      rangeDays: 7,
      clock: CLOCK,
      capacityFailureCode: null,
    });

    expect(model.series).toHaveLength(7);
    expect(model.mergesTotal).toBe(28); // 7 days * 4 merges
    expect(model.occupancyHoursTotal).toBe(59.5); // 7 * 8.5
    // Never computes a median-of-medians for a multi-day sub-slice; points to daily readout + full pooled median.
    expect(model.cycleDisplay.medianMs).toBeNull();
    expect(model.cycleDisplay.fullWindowMedianMs).toBe(4_860_000);
    expect(model.cycleDisplay.note).toContain("1h 21m");
  });

  it("handles host display filtering for both fresh hosts and stale hosts", () => {
    const source = lineWithHealth(true);

    const pineFiltered = filterLineByHost(source, "host-pine");
    const pine = relayHealthView({
      line: pineFiltered,
      sourceLine: source,
      hostScope: "host-pine",
      rangeDays: 14,
      clock: CLOCK,
      capacityFailureCode: null,
    });
    expect(pine.coverage.kind).toBe("stale");
    expect(pine.coverage.badge).toBe("Stale report");
    expect(pine.capacity?.unknown).toBe(true);
    expect(pine.capacity?.busySlots).toBeNull();
    expect(pine.capacity?.totalSlots).toBeNull();
    expect(pine.hosts.map((h) => h.name)).toEqual(["Pine"]);
    expect(pine.coverage.hostScopedHistoryNote).toContain("Pine");

    const cedarFiltered = filterLineByHost(source, "host-cedar");
    const cedar = relayHealthView({
      line: cedarFiltered,
      sourceLine: source,
      hostScope: "host-cedar",
      rangeDays: 14,
      clock: CLOCK,
      capacityFailureCode: null,
    });
    expect(cedar.coverage.kind).toBe("current");
    expect(cedar.capacity?.unknown).toBe(false);
    expect(cedar.capacity?.busySlots).toBe(4);
    expect(cedar.capacity?.totalSlots).toBe(6);
  });

  it("withholds machine and fleet capacity for non-owner viewers", () => {
    const scoped = lineWithHealth(false);
    const model = relayHealthView({
      line: scoped,
      sourceLine: scoped,
      hostScope: ALL_HOSTS,
      rangeDays: 14,
      clock: CLOCK,
      capacityFailureCode: "viewer-refused",
    });

    expect(model.fleetResourcesVisible).toBe(false);
    expect(model.capacity).toBeNull();
    expect(model.hosts.every((h) => h.capacityLabel === null)).toBe(true);
    expect(capacitySlots(model.hosts)).toEqual([]);
    expect(model.coverage.detail).not.toContain("Combined capacity");
    expect(model.coverage.detail).toContain("Cedar");
    expect(model.coverage.detail).toContain("Pine");
  });

  it("never labels fresh green hosts without slot telemetry as stale", () => {
    const source = lineWithHealth(true);
    const noSlotsLine: LineSnapshot = {
      ...source,
      hosts: (source.hosts ?? [])
        .filter((h) => h.health === "green")
        .map(({ capacity: _cap, ...h }) => h),
      health: {
        ...(source.health as DashboardHealthSummary),
        capacity: {
          busySlots: null,
          totalSlots: null,
          occupancy: null,
          includedHosts: [],
          excludedStaleHosts: [],
          partialCoverage: false,
        },
        hosts: (source.health as DashboardHealthSummary).hosts
          .filter((h) => h.health === "green")
          .map(({ capacity: _cap, ...h }) => ({
            ...h,
            includedInCapacity: false,
          })),
      },
    };
    const model = relayHealthView({
      line: noSlotsLine,
      sourceLine: noSlotsLine,
      hostScope: ALL_HOSTS,
      rangeDays: 14,
      clock: CLOCK,
      capacityFailureCode: null,
    });

    expect(model.coverage.kind).toBe("current");
    expect(model.coverage.badge).toBe("Current");
    expect(model.capacity?.occupancyLabel).toBe("No slot data");
    expect(model.capacity?.excludedStaleHosts).toEqual([]);
  });

  it("formats cycle times clearly", () => {
    expect(formatCycleTime(null)).toBe("No samples");
    expect(formatCycleTime(30_000)).toBe("<1m");
    expect(formatCycleTime(2_700_000)).toBe("45m");
    expect(formatCycleTime(4_860_000)).toBe("1h 21m");
  });
});
