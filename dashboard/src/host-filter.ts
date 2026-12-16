/**
 * Client-side host display filter for multi-host hub and standalone dashboards.
 *
 * Filtering narrows displayed view data strictly in the browser without
 * mutating the snapshot or triggering extra server requests. Standalone
 * single-host dashboards (`line.hosts === undefined`) pass through untouched.
 */
import type {
  DashboardHealthSummary,
  HostHealthSummary,
  LineHost,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";

export const ALL_HOSTS = "all";

export type HostScope = typeof ALL_HOSTS | (string & {});

export interface HostOption {
  id: string;
  name: string;
  health: "green" | "stale";
}

interface HostStamped {
  host?: string | undefined;
  hostName?: string | undefined;
}

/** Enrolled hosts available for display filtering, preserving hub order. */
export function hostsOf(line: LineSnapshot | null): HostOption[] {
  if (line === null) return [];
  const seen = new Map<string, HostOption>();
  for (const h of line.hosts ?? []) {
    if (!seen.has(h.host)) {
      seen.set(h.host, {
        id: h.host,
        name: h.name || h.host,
        health: h.health,
      });
    }
  }
  const stamped: HostStamped[] = [
    ...line.sessions,
    ...line.needs,
    ...line.queue,
    ...(line.ready ?? []),
    ...line.repos,
    ...(line.answeredHolds ?? []),
    ...(line.settled ?? []),
    ...(line.carried ?? []),
  ];
  for (const item of stamped) {
    const id = item.host?.trim();
    if (!id || seen.has(id)) continue;
    seen.set(id, {
      id,
      name: item.hostName?.trim() || id,
      health: "green",
    });
  }
  return [...seen.values()];
}

/** Resolves a requested host scope against the currently known hosts; falls back to `all`. */
export function resolveHostScope(
  scope: HostScope,
  hosts: readonly HostOption[],
): HostScope {
  if (scope === ALL_HOSTS || hosts.length === 0) return ALL_HOSTS;
  return hosts.some((h) => h.id === scope) ? scope : ALL_HOSTS;
}

/** Display label for a host option, marking stale hosts explicitly. */
export function hostOptionLabel(option: HostOption): string {
  return option.health === "stale" ? `${option.name} · stale` : option.name;
}

/** Reads an initial host scope from a query string; defaults to `all`. */
export function hostScopeOf(search: string): HostScope {
  const value = new URLSearchParams(search).get("host")?.trim();
  return value && value !== ALL_HOSTS ? value : ALL_HOSTS;
}

function matchesHost(
  item: HostStamped,
  scope: string,
  hostName: string | null,
): boolean {
  if (item.host !== undefined) return item.host === scope;
  if (hostName !== null && item.hostName !== undefined)
    return item.hostName === hostName;
  return false;
}

function filterHealthByHost(
  health: DashboardHealthSummary,
  scope: string,
): DashboardHealthSummary {
  const hosts: HostHealthSummary[] = health.hosts.filter(
    (h) => h.host === scope,
  );
  if (health.capacity === null) {
    return { ...health, hosts };
  }
  const included = hosts.filter(
    (h) => h.includedInCapacity && h.capacity !== undefined,
  );
  const excludedStaleHosts = hosts
    .filter((h) => h.health === "stale" || !h.includedInCapacity)
    .map((h) => h.host);
  let busySlots = 0;
  let totalSlots = 0;
  let hasCounts = false;
  for (const host of included) {
    const busy = host.capacity?.busySlots;
    const total = host.capacity?.totalSlots;
    if (typeof busy === "number" && typeof total === "number") {
      busySlots += busy;
      totalSlots += total;
      hasCounts = true;
    }
  }
  return {
    ...health,
    hosts,
    capacity: {
      busySlots: hasCounts ? busySlots : null,
      totalSlots: hasCounts ? totalSlots : null,
      occupancy: hasCounts && totalSlots > 0 ? busySlots / totalSlots : null,
      includedHosts: included.map((h) => h.host),
      excludedStaleHosts,
      partialCoverage:
        excludedStaleHosts.length > 0 || included.length < hosts.length,
    },
  };
}

function buildSummaryCounts(
  sessions: LineSnapshot["sessions"],
  needs: LineSnapshot["needs"],
  queue: LineSnapshot["queue"],
  ready: LineSnapshot["ready"],
  repos: LineSnapshot["repos"],
  hosts: LineHost[] | undefined,
): NonNullable<LineSnapshot["summary"]> {
  return {
    sessions: sessions.length,
    needs: needs.length,
    ready: ready?.length ?? 0,
    mergeNow: ready?.filter((r) => r.lane === "merge-now").length ?? 0,
    queue: queue.length,
    repos: repos.length,
    hosts: hosts?.length ?? 0,
    openDecisions: needs.reduce((n, item) => n + item.decisions.length, 0),
  };
}

/**
 * Returns a view of `line` narrowed to `scope` for client-side display.
 * Never mutates `line` and returns it unchanged when `scope` is `all` or
 * when the dashboard is running in standalone single-host mode.
 */
export function filterLineByHost(
  line: LineSnapshot | null,
  scope: HostScope,
): LineSnapshot | null {
  if (line === null) return null;
  const hosts = hostsOf(line);
  const active = resolveHostScope(scope, hosts);
  if (active === ALL_HOSTS) return line;
  const hostName = hosts.find((h) => h.id === active)?.name ?? null;
  const keep = <T extends HostStamped>(items: T[]): T[] =>
    items.filter((item) => matchesHost(item, active, hostName));

  const filteredSessions = keep(line.sessions);
  const filteredNeeds = keep(line.needs);
  const filteredQueue = keep(line.queue);
  const filteredRepos = keep(line.repos);
  const filteredReady = line.ready ? keep(line.ready) : undefined;
  const filteredHosts = line.hosts?.filter((h) => h.host === active);
  const next: LineSnapshot = {
    ...line,
    sessions: filteredSessions,
    needs: filteredNeeds,
    queue: filteredQueue,
    repos: filteredRepos,
  };
  if (filteredReady !== undefined) next.ready = filteredReady;
  if (filteredHosts !== undefined) next.hosts = filteredHosts;
  if (line.answeredHolds !== undefined)
    next.answeredHolds = keep(line.answeredHolds);
  if (line.settled !== undefined) next.settled = keep(line.settled);
  if (line.carried !== undefined) next.carried = keep(line.carried);
  if (line.health !== undefined)
    next.health = filterHealthByHost(line.health, active);
  if (line.summary !== undefined)
    next.summary = buildSummaryCounts(
      filteredSessions,
      filteredNeeds,
      filteredQueue,
      filteredReady,
      filteredRepos,
      filteredHosts,
    );
  return next;
}
