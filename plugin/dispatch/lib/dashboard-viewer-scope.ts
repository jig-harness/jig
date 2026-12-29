/**
 * Server-side viewer-grant enforcement for `LineSnapshot`, `StateAnswer`,
 * `RowsAnswer`, and hub-sourced snapshots.
 *
 * Portable (zero `node:` / `bun:` imports) so both `plugin/dispatch/` and
 * `plugin/hub/core/` enforce identical grant semantics before serialization:
 * - Ungranted repositories are excluded from every row collection, host
 *   repository list, dependency-hold reference, filter option list, recurring
 *   class list, and derived aggregate count.
 * - Unowned machine/fleet details (accounts, host-level needs, host load
 *   gauges, local process views, drivers, tick internals, hub job/sink
 *   internals, and host capacity/resources) are omitted for viewers without
 *   fleet-resource visibility.
 */
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type {
  HubHealth,
  LineAnsweredHold,
  LineHealth,
  LineHost,
  LineNeed,
  LineReady,
  LineRepo,
  LineSnapshot,
  LocalView,
  StateAnswer,
} from "./dashboard-contract.ts";
import type {
  DashboardHealthSummary,
  LineSummaryCounts,
} from "./dashboard-relay-contract.ts";
import type { LogRow } from "./log.ts";

const SPEND_PREFIX = "spend-against-host:";

/** One log row as a viewer without fleet visibility receives it: no account, Jig release, transcript or diagnostic path. */
export function publicLogRow(row: LogRow): LogRow {
  if (row.kind === "ended") {
    const {
      release: _release,
      transcript: _transcript,
      diagnostic: _diagnostic,
      ...rest
    } = row;
    return { ...rest, account: "" };
  }
  const { release: _release, ...rest } = row;
  return { ...rest, account: null };
}

/** Authenticated viewer grant evaluated on the server before serialization. */
export interface ViewerScope {
  /** Normalized viewer identity (lowercase). */
  readonly viewer: string;
  /** `"all"` or explicit `owner/name` repository slugs (case-insensitive). */
  readonly repositories: "all" | readonly string[];
  /**
   * Whether this viewer may see machine/fleet-level resources (accounts,
   * host load, drivers, local views, ticks, hub jobs/sinks, capacity totals).
   * Machine/fleet resources require an all-repositories grant (`"all"`);
   * defaults to `true`, and `false` hides them.
   */
  readonly fleetResources?: boolean;
}

/** Normalize a repository slug for case-insensitive grant comparisons. */
function normRepo(repo: string): string {
  return repo.trim().toLowerCase();
}

/** Whether `scope` grants access to machine/fleet-level resources. */
export function viewerSeesFleetResources(scope: ViewerScope): boolean {
  return scope.repositories === "all" && (scope.fleetResources ?? true);
}

/** Whether `scope` permits reading records belonging to `repository`. */
export function viewerAllowsRepo(
  scope: ViewerScope,
  repository: string | null | undefined,
): boolean {
  if (repository == null || repository.trim() === "") return false;
  const normalized = normRepo(repository);
  if (normalized === "host") return viewerSeesFleetResources(scope);
  if (scope.repositories === "all") return true;
  return scope.repositories.some((granted) => normRepo(granted) === normalized);
}

/** Look up a viewer's `ViewerScope` from a configured grant list (case-insensitive). */
export function findViewerScope(
  grants: readonly ViewerScope[],
  viewer: string,
): ViewerScope | null {
  const normalized = viewer.trim().toLowerCase();
  if (normalized === "") return null;
  return (
    grants.find((grant) => grant.viewer.trim().toLowerCase() === normalized) ??
    null
  );
}

/** Compute viewer-scoped aggregate counts strictly from visible records. */
export function summarizeLine(line: LineSnapshot): LineSummaryCounts {
  const ready = line.ready ?? [];
  const openDecisions = line.needs.reduce(
    (sum, need) => sum + need.decisions.length,
    0,
  );
  return {
    sessions: line.sessions.length,
    needs: line.needs.length,
    ready: ready.length,
    mergeNow: ready.filter((card) => card.lane === "merge-now").length,
    queue: line.queue.length,
    repos: line.repos.length,
    hosts: line.hosts?.length ?? 1,
    openDecisions,
  };
}

function repoSlugOf(repo: LineRepo): string | null {
  return repo.slug ?? repo.lastSlug ?? null;
}

function filterReadyCard(card: LineReady, scope: ViewerScope): LineReady {
  if (card.mergeEvidence === undefined) return card;
  const holds = card.mergeEvidence.dependencyHoldsReleased.filter((hold) =>
    viewerAllowsRepo(scope, hold.repo),
  );
  return {
    ...card,
    mergeEvidence: {
      ...card.mergeEvidence,
      dependencyHoldsReleased: holds,
    },
  };
}

function publicNeed(need: LineNeed): LineNeed {
  return {
    ...need,
    workspace: null,
    workspaces: [],
    notified:
      need.notified === null ? null : { ...need.notified, workspace: null },
  };
}

function filterAnsweredHold(
  hold: LineAnsweredHold,
  scope: ViewerScope,
  fleet: boolean,
): LineAnsweredHold | null {
  if (!viewerAllowsRepo(scope, hold.repo)) return null;
  if (hold.need === undefined) return hold;
  if (!viewerAllowsRepo(scope, hold.need.repo)) {
    const { need: _omitted, ...rest } = hold;
    return rest;
  }
  return fleet ? hold : { ...hold, need: publicNeed(hold.need) };
}

function filterHostsForViewer(
  hosts: readonly LineHost[],
  scope: ViewerScope,
): LineHost[] {
  const fleet = viewerSeesFleetResources(scope);
  const kept: LineHost[] = [];
  for (const host of hosts) {
    const repositories = host.repositories.filter((repo) =>
      viewerAllowsRepo(scope, repo),
    );
    if (scope.repositories !== "all" && repositories.length === 0) continue;
    const { capacity, resources, version, ...base } = host;
    kept.push({
      ...base,
      version: fleet ? version : null,
      repositories,
      ...(fleet && capacity !== undefined ? { capacity } : {}),
      ...(fleet && resources !== undefined ? { resources } : {}),
    });
  }
  return kept;
}

function filterHubHealthForViewer(
  hubHealth: HubHealth,
  visibleHosts: ReadonlySet<string>,
  scope: ViewerScope,
): HubHealth {
  const fleet = viewerSeesFleetResources(scope);
  const feeds = hubHealth.feeds.filter((feed) => {
    if (feed.feed.startsWith("host:"))
      return visibleHosts.has(feed.feed.slice("host:".length));
    return fleet;
  });
  const thresholds = hubHealth.thresholds.filter((row) => {
    if (row.signal.startsWith(SPEND_PREFIX))
      return viewerAllowsRepo(scope, row.signal.slice(SPEND_PREFIX.length));
    return fleet;
  });
  return {
    ...hubHealth,
    jobs: fleet ? hubHealth.jobs : [],
    feeds,
    thresholds,
    sinks: fleet ? hubHealth.sinks : [],
    changes: fleet
      ? hubHealth.changes
      : { held: {}, wakeups: 0, cursorsExpired: 0 },
  };
}

function filterHealthSummaryForViewer(
  health: DashboardHealthSummary,
  scope: ViewerScope,
): DashboardHealthSummary {
  const fleet = viewerSeesFleetResources(scope);
  const hosts = health.hosts.flatMap((host) => {
    const repositories = host.repositories.filter((repo) =>
      viewerAllowsRepo(scope, repo),
    );
    if (scope.repositories !== "all" && repositories.length === 0) return [];
    const { capacity, resources, ...base } = host;
    return [
      {
        ...base,
        repositories,
        ...(fleet && capacity !== undefined ? { capacity } : {}),
        ...(fleet && resources !== undefined ? { resources } : {}),
      },
    ];
  });
  if (!fleet) {
    return {
      ...health,
      capacity: null,
      hosts,
      fleetResourcesVisible: false,
    };
  }
  return { ...health, hosts, fleetResourcesVisible: true };
}

function filterReposForViewer(
  repos: LineSnapshot["repos"],
  scope: ViewerScope,
  fleet: boolean,
): LineSnapshot["repos"] {
  return repos
    .filter((repo) => viewerAllowsRepo(scope, repoSlugOf(repo)))
    .map((repo) => (fleet ? repo : { ...repo, path: "" }));
}

function filterSessionsForViewer(
  sessions: LineSnapshot["sessions"],
  scope: ViewerScope,
  fleet: boolean,
): LineSnapshot["sessions"] {
  return sessions
    .filter((session) => viewerAllowsRepo(scope, session.repo))
    .map((session) =>
      fleet ? session : { ...session, account: "", workspace: null },
    );
}

function filterNeedsForViewer(
  needs: LineSnapshot["needs"],
  scope: ViewerScope,
  fleet: boolean,
): LineNeed[] {
  return needs
    .filter((need) => viewerAllowsRepo(scope, need.repo))
    .map((need) => (fleet ? need : publicNeed(need)));
}

function keepReposOf<T extends { repo: string }>(
  items: readonly T[] | undefined,
  scope: ViewerScope,
): T[] | undefined {
  return items?.filter((item) => viewerAllowsRepo(scope, item.repo));
}

function filterReadyForViewer(
  ready: LineSnapshot["ready"],
  scope: ViewerScope,
): LineSnapshot["ready"] {
  return ready
    ?.filter((card) => viewerAllowsRepo(scope, card.repo))
    .map((card) => filterReadyCard(card, scope));
}

function filterAnsweredHoldsForViewer(
  holds: LineSnapshot["answeredHolds"],
  scope: ViewerScope,
  fleet: boolean,
): LineSnapshot["answeredHolds"] {
  return holds
    ?.map((hold) => filterAnsweredHold(hold, scope, fleet))
    .filter((hold): hold is LineAnsweredHold => hold !== null);
}

function filterHostsPart(
  hosts: LineSnapshot["hosts"],
  scope: ViewerScope,
): LineSnapshot["hosts"] {
  return hosts === undefined ? undefined : filterHostsForViewer(hosts, scope);
}

function filterHubHealthPart(
  hubHealth: LineSnapshot["hubHealth"],
  hosts: LineSnapshot["hosts"],
  scope: ViewerScope,
): LineSnapshot["hubHealth"] {
  if (hubHealth === undefined) return undefined;
  const ids = new Set((hosts ?? []).map((h) => h.host));
  return filterHubHealthForViewer(hubHealth, ids, scope);
}

function filterHealthPart(
  health: LineSnapshot["health"],
  scope: ViewerScope,
  healthScoped: boolean,
): LineSnapshot["health"] {
  if (health === undefined || !healthScoped) return undefined;
  return filterHealthSummaryForViewer(health, scope);
}

/**
 * Filter a `LineSnapshot` strictly against `scope`, omitting ungranted
 * repositories and out-of-scope machine/fleet details from both individual
 * records and every derived aggregate count.
 */
export function filterLineSnapshotForViewer(
  line: LineSnapshot,
  scope: ViewerScope,
  options?: { readonly healthScoped?: boolean },
): LineSnapshot {
  const fleet = viewerSeesFleetResources(scope);
  const healthScoped =
    scope.repositories === "all" || options?.healthScoped === true;
  // Strip every viewer-scoped field before spreading, so a raw value can never
  // survive through the base when its filtered value is omitted.
  const {
    drivers: _drivers,
    driversUnread: _driversUnread,
    load: _load,
    ticks: _ticks,
    recentTicksMs: _recentTicksMs,
    localSources: _localSources,
    localValues: _localValues,
    prioritiesEnforceReason: _prioritiesEnforceReason,
    ingested: _ingested,
    plugin: _plugin,
    exitStatus: _exitStatus,
    accounts: _accounts,
    lastAccount: _lastAccount,
    sessions: _sessions,
    needs: _needs,
    queue: _queue,
    repos: _repos,
    ready: _ready,
    carried: _carried,
    parks: _parks,
    settled: _settled,
    answeredHolds: _answeredHolds,
    work: _work,
    hosts: _hosts,
    hubHealth: _hubHealth,
    worldObservedAt: _worldObservedAt,
    health: _health,
    ...publicBase
  } = line;
  const repos = filterReposForViewer(line.repos, scope, fleet);
  const newestWorldMs = repos.reduce(
    (best, repo) => Math.max(best, parseMs(repo.worldObservedAt ?? "") || 0),
    0,
  );
  const sessions = filterSessionsForViewer(line.sessions, scope, fleet);
  const needs = filterNeedsForViewer(line.needs, scope, fleet);
  const queue = line.queue.filter((item) => viewerAllowsRepo(scope, item.repo));
  const ready = filterReadyForViewer(line.ready, scope);
  const carried = keepReposOf(line.carried, scope);
  const parks = keepReposOf(line.parks, scope);
  const settled = keepReposOf(line.settled, scope);
  const answeredHolds = filterAnsweredHoldsForViewer(
    line.answeredHolds,
    scope,
    fleet,
  );
  const work = keepReposOf(line.work, scope);
  const hosts = filterHostsPart(line.hosts, scope);
  const hubHealth = filterHubHealthPart(line.hubHealth, hosts, scope);
  const health = filterHealthPart(line.health, scope, healthScoped);

  const filtered: LineSnapshot = {
    ...publicBase,
    plugin: fleet ? line.plugin : null,
    exitStatus: fleet ? line.exitStatus : null,
    accounts: fleet ? line.accounts : [],
    lastAccount: fleet ? line.lastAccount : null,
    repos,
    sessions,
    needs,
    queue,
    ...(ready === undefined ? {} : { ready }),
    ...(carried === undefined ? {} : { carried }),
    ...(parks === undefined ? {} : { parks }),
    ...(settled === undefined ? {} : { settled }),
    ...(answeredHolds === undefined ? {} : { answeredHolds }),
    ...(work === undefined ? {} : { work }),
    ...(hosts === undefined ? {} : { hosts }),
    ...(hubHealth === undefined ? {} : { hubHealth }),
    ...(newestWorldMs > 0 ? { worldObservedAt: isoFromMs(newestWorldMs) } : {}),
    ...(health === undefined ? {} : { health }),
  };

  return {
    ...filtered,
    summary: summarizeLine(filtered),
  };
}

/** Withhold a `LineHealth`'s host capacity figures from a viewer without fleet visibility. */
export function filterLineHealthForViewer(
  health: LineHealth,
  scope: ViewerScope,
): LineHealth {
  if (viewerSeesFleetResources(scope)) return health;
  const gap = {
    field: "slots",
    reason: "what a host runs is shown to a viewer of the whole fleet only",
  };
  const gaps = health.gaps.some(
    (existing) =>
      existing.field === gap.field && existing.reason === gap.reason,
  )
    ? health.gaps
    : [...health.gaps, gap];
  return {
    ...health,
    busy: null,
    slots: null,
    hosts: health.hosts.map((host) => ({ ...host, busy: null, slots: null })),
    gaps,
  };
}

/** Filter a host-local `LocalView` against `scope` (`null` when viewer lacks fleet/machine visibility). */
export function filterLocalViewForViewer(
  local: LocalView | null | undefined,
  scope: ViewerScope,
): LocalView | null {
  if (local == null) return null;
  return viewerSeesFleetResources(scope) ? local : null;
}

/** Filter `StateAnswer` strictly against `scope` before serialization. */
export function filterStateAnswerForViewer(
  answer: StateAnswer,
  scope: ViewerScope,
): StateAnswer {
  const fleet = viewerSeesFleetResources(scope);
  const {
    local: _local,
    localUnread: _localUnread,
    cursor: _cursor,
    ...base
  } = answer;
  return {
    ...base,
    line:
      answer.line === null
        ? null
        : filterLineSnapshotForViewer(answer.line, scope),
    ...(answer.local === undefined
      ? {}
      : { local: filterLocalViewForViewer(answer.local, scope) }),
    ...(fleet && answer.localUnread !== undefined
      ? { localUnread: answer.localUnread }
      : {}),
    ...(scope.repositories === "all" && answer.cursor !== undefined
      ? { cursor: answer.cursor }
      : {}),
  };
}
