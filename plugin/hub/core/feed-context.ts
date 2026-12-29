/**
 * What every `/feed` operation starts from (`feed-routes.ts`): the hosts the
 * viewer's grant shows, each with its granted repositories, its active
 * incarnation and how fresh its reports are.
 */
import { ok, type Outcome } from "../../shared/outcome.ts";
import type { FeedHostInfo } from "./feed-fold.ts";
import {
  filterGrantRepositories,
  hostVisibleToGrant,
  type ViewerGrant,
} from "./feed-grants.ts";
import { readActiveIncarnation } from "./feed-operations.ts";
import { scopeHostInfo } from "./feed-scope.ts";
import type { HealthReport } from "./health.ts";
import { type Enrollment, listHosts } from "./host-operations.ts";
import { DIRECTORY_PARTITION, hostPartition } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { UnitContext } from "./unit.ts";

export interface FeedRouteOptions {
  readonly ports: Pick<HubPorts, "storage" | "clock" | "observability"> &
    Partial<Pick<HubPorts, "changes">>;
  readonly grants: readonly ViewerGrant[];
  readonly version: string;
  readonly health: () => HealthReport;
}

type FeedPorts = FeedRouteOptions["ports"];

export interface ResolvedHost {
  readonly enrollment: Enrollment;
  readonly repositories: readonly string[];
  readonly active: {
    readonly incarnation: string;
    readonly acknowledgement: number;
  } | null;
  readonly health: "green" | "stale";
  readonly lastReportAt: number | null;
}

type HostHealth = Pick<ResolvedHost, "health" | "lastReportAt">;

/** What the hub's health says of each host's reports, by host. */
function healthByHost(health: HealthReport): Map<string, HostHealth> {
  const byHost = new Map<string, HostHealth>();
  for (const feed of health.feeds) {
    if (!feed.feed.startsWith("host:")) continue;
    byHost.set(feed.feed.slice("host:".length), {
      health: feed.class,
      lastReportAt: feed.ageMs === null ? null : health.at - feed.ageMs,
    });
  }
  return byHost;
}

/** Loads active non-revoked enrolled hosts visible to `grant` with their active incarnations. */
async function resolveVisibleHosts(
  ports: FeedPorts,
  context: UnitContext,
  grant: ViewerGrant,
  health: HealthReport,
): Promise<Outcome<ResolvedHost[]>> {
  const listed = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    listHosts,
    null,
  );
  if (!listed.ok) return listed;
  const hostHealth = healthByHost(health);
  const visible = listed.value.filter(
    (e) =>
      e.revokedAt === null && hostVisibleToGrant(grant, e.scope.repositories),
  );
  const resolved: ResolvedHost[] = [];
  for (const enrollment of visible) {
    const repositories = filterGrantRepositories(
      grant,
      enrollment.scope.repositories,
    );
    const active = await ports.storage.run(
      context,
      hostPartition(enrollment.host),
      readActiveIncarnation,
      {},
    );
    if (!active.ok) return active;
    const h = hostHealth.get(enrollment.host);
    resolved.push({
      enrollment,
      repositories,
      active: active.value,
      health: h?.health ?? "stale",
      lastReportAt: h?.lastReportAt ?? null,
    });
  }
  resolved.sort((a, b) => a.enrollment.host.localeCompare(b.enrollment.host));
  return ok(resolved);
}

export function toFeedHostInfo(
  grant: ViewerGrant,
  resolved: ResolvedHost,
): FeedHostInfo {
  return scopeHostInfo(grant, {
    host: resolved.enrollment.host,
    name: resolved.enrollment.request.name,
    incarnation: resolved.active?.incarnation ?? null,
    version: resolved.enrollment.request.version ?? null,
    repositories: resolved.repositories,
    lastReportAt: resolved.lastReportAt,
    health: resolved.health,
  });
}

export interface FeedReadContext {
  readonly nowMs: number;
  readonly health: HealthReport;
  readonly hosts: readonly ResolvedHost[];
  readonly visibleIds: ReadonlySet<string>;
}

export async function loadFeedContext(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
): Promise<Outcome<FeedReadContext>> {
  const nowMs = options.ports.clock.now();
  const health = options.health();
  const hosts = await resolveVisibleHosts(
    options.ports,
    context,
    grant,
    health,
  );
  if (!hosts.ok) return hosts;
  return ok({
    nowMs,
    health,
    hosts: hosts.value,
    visibleIds: new Set(hosts.value.map((h) => h.enrollment.host)),
  });
}
