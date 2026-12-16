import { describe, expect, it } from "bun:test";
import type { LineSnapshot } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { fixture } from "../fixtures.ts";
import {
  ALL_HOSTS,
  filterLineByHost,
  hostOptionLabel,
  hostScopeOf,
  hostsOf,
  resolveHostScope,
} from "./host-filter.ts";

function multiHostSnapshot(): LineSnapshot {
  const base = fixture("merge").line;
  if (base === null) throw new Error("merge fixture missing line");
  return {
    ...base,
    hosts: [
      {
        host: "host-cedar",
        name: "Cedar",
        incarnation: "inc-1",
        version: "0.430.0",
        repositories: ["example-org/web"],
        lastReportAt: "2026-11-03T16:45:00.000Z",
        health: "green",
      },
      {
        host: "host-pine",
        name: "Pine",
        incarnation: "inc-2",
        version: "0.430.0",
        repositories: ["example-org/api"],
        lastReportAt: "2026-11-03T15:00:00.000Z",
        health: "stale",
      },
    ],
    sessions: base.sessions.map((s, i) => ({
      ...s,
      host: i % 2 === 0 ? "host-cedar" : "host-pine",
      hostName: i % 2 === 0 ? "Cedar" : "Pine",
    })),
    needs: base.needs.map((n, i) => ({
      ...n,
      host: i % 2 === 0 ? "host-cedar" : "host-pine",
      hostName: i % 2 === 0 ? "Cedar" : "Pine",
    })),
    queue: base.queue.map((q, i) => ({
      ...q,
      host: i % 2 === 0 ? "host-cedar" : "host-pine",
      hostName: i % 2 === 0 ? "Cedar" : "Pine",
    })),
    ready: (base.ready ?? []).map((r, i) => ({
      ...r,
      host: i % 2 === 0 ? "host-cedar" : "host-pine",
      hostName: i % 2 === 0 ? "Cedar" : "Pine",
    })),
    repos: base.repos.map((r, i) => ({
      ...r,
      host: i % 2 === 0 ? "host-cedar" : "host-pine",
      hostName: i % 2 === 0 ? "Cedar" : "Pine",
    })),
    health: {
      generatedAt: "2026-11-03T16:46:00.000Z",
      windowDays: 7,
      capacity: {
        busySlots: 2,
        totalSlots: 4,
        occupancy: 0.5,
        includedHosts: ["host-cedar"],
        excludedStaleHosts: ["host-pine"],
        partialCoverage: true,
      },
      merges: { total: 4, medianCycleMs: 3_600_000, cycleSampleCount: 4 },
      stalled: 1,
      occupancyHours: 12,
      series: [],
      hosts: [
        {
          host: "host-cedar",
          name: "Cedar",
          health: "green",
          reportAgeMs: 60_000,
          lastReportAt: "2026-11-03T16:45:00.000Z",
          repositories: ["example-org/web"],
          includedInCapacity: true,
          capacity: { busySlots: 2, totalSlots: 4, occupancy: 0.5 },
        },
        {
          host: "host-pine",
          name: "Pine",
          health: "stale",
          reportAgeMs: 6_360_000,
          lastReportAt: "2026-11-03T15:00:00.000Z",
          repositories: ["example-org/api"],
          includedInCapacity: false,
        },
      ],
      fleetResourcesVisible: true,
    },
  };
}

describe("host display filter", () => {
  it("lists enrolled hosts and flags stale hosts in option labels", () => {
    const line = multiHostSnapshot();
    const hosts = hostsOf(line);
    expect(hosts).toEqual([
      { id: "host-cedar", name: "Cedar", health: "green" },
      { id: "host-pine", name: "Pine", health: "stale" },
    ]);
    expect(hosts.map(hostOptionLabel)).toEqual(["Cedar", "Pine · stale"]);
  });

  it("leaves standalone single-host dashboards untouched", () => {
    const standalone = fixture("merge").line;
    if (standalone === null) throw new Error("merge fixture missing line");
    expect(hostsOf(standalone)).toEqual([]);
    expect(resolveHostScope("host-cedar", [])).toBe(ALL_HOSTS);
    expect(filterLineByHost(standalone, "host-cedar")).toBe(standalone);
    expect(filterLineByHost(standalone, ALL_HOSTS)).toBe(standalone);
  });

  it("filters displayed records across views without mutating the source snapshot", () => {
    const line = multiHostSnapshot();
    const origSessions = line.sessions.length;
    const origNeeds = line.needs.length;
    const origReady = line.ready?.length ?? 0;

    const cedar = filterLineByHost(line, "host-cedar");
    expect(cedar).not.toBeNull();
    expect(cedar?.sessions.every((s) => s.host === "host-cedar")).toBe(true);
    expect(cedar?.needs.every((n) => n.host === "host-cedar")).toBe(true);
    expect(cedar?.queue.every((q) => q.host === "host-cedar")).toBe(true);
    expect(cedar?.ready?.every((r) => r.host === "host-cedar")).toBe(true);
    expect(cedar?.hosts?.map((h) => h.host)).toEqual(["host-cedar"]);
    expect(cedar?.health?.capacity?.partialCoverage).toBe(false);
    expect(cedar?.health?.capacity?.busySlots).toBe(2);

    const pine = filterLineByHost(line, "host-pine");
    expect(pine?.sessions.every((s) => s.host === "host-pine")).toBe(true);
    expect(pine?.health?.capacity?.excludedStaleHosts).toEqual(["host-pine"]);
    expect(pine?.health?.capacity?.partialCoverage).toBe(true);
    expect(pine?.health?.capacity?.busySlots).toBeNull();

    // Source snapshot was never mutated.
    expect(line.sessions.length).toBe(origSessions);
    expect(line.needs.length).toBe(origNeeds);
    expect(line.ready?.length ?? 0).toBe(origReady);
  });

  it("supports single-host hub mode cleanly for both all and that host", () => {
    const line = multiHostSnapshot();
    const toCedar = <T extends { host?: string; hostName?: string }>(
      items: T[],
    ): T[] =>
      items.map((item) => ({ ...item, host: "host-cedar", hostName: "Cedar" }));
    const singleHostLine: LineSnapshot = {
      ...line,
      hosts: (line.hosts ?? []).slice(0, 1),
      sessions: toCedar(line.sessions),
      needs: toCedar(line.needs),
      queue: toCedar(line.queue),
      ready: toCedar(line.ready ?? []),
      repos: toCedar(line.repos),
    };
    expect(hostsOf(singleHostLine)).toHaveLength(1);
    expect(
      filterLineByHost(singleHostLine, "host-cedar")?.sessions.length,
    ).toBe(singleHostLine.sessions.length);
  });

  it("reads initial host scope from query string and falls back on unknown host", () => {
    expect(hostScopeOf("?host=host-pine")).toBe("host-pine");
    expect(hostScopeOf("?host=all")).toBe(ALL_HOSTS);
    expect(hostScopeOf("")).toBe(ALL_HOSTS);
    const hosts = hostsOf(multiHostSnapshot());
    expect(resolveHostScope("host-unknown", hosts)).toBe(ALL_HOSTS);
  });
});
