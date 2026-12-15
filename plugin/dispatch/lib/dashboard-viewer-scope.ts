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
import type {
  HubHealth,
  LineAnsweredHold,
  LineHost,
  LineNeed,
  LineReady,
  LineRepo,
  LineSnapshot,
  LocalView,
  RowsAnswer,
  StateAnswer,
} from "./dashboard-contract.ts";
import type {
  DashboardHealthSummary,
  LineSummaryCounts,
} from "./dashboard-relay-contract.ts";
import type { LogRow } from "./log.ts";

const HIDDEN_BUCKET = "event: notices_read";
const SPEND_PREFIX = "spend-against-host:";

/** Authenticated viewer grant evaluated on the server before serialization. */
export interface ViewerScope {
  /** Normalized viewer identity (lowercase). */
  readonly viewer: string;
  /** `"all"` or explicit `owner/name` repository slugs (case-insensitive). */
  readonly repositories: "all" | readonly string[];
  /**
   * Whether this viewer may see machine/fleet-level resources (accounts,
   * host load, drivers, local views, ticks, hub jobs/sinks, capacity totals).
   * Defaults to `repositories === "all"`.
   */
  readonly fleetResources?: boolean;
}

/** Normalize a repository slug for case-insensitive grant comparisons. */
function normRepo(repo: string): string {
  return repo.trim().toLowerCase();
}

/** Whether `scope` grants access to machine/fleet-level resources. */
export function viewerSeesFleetResources(scope: ViewerScope): boolean {
  return scope.fleetResources ?? scope.repositories === "all";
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

function filterAnsweredHold(
  hold: LineAnsweredHold,
  scope: ViewerScope,
): LineAnsweredHold | null {
  if (!viewerAllowsRepo(scope, hold.repo)) return null;
  if (hold.need === undefined) return hold;
  if (!viewerAllowsRepo(scope, hold.need.repo)) {
    const { need: _omitted, ...rest } = hold;
    return rest;
  }
  return hold;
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
    const { capacity, resources, ...base } = host;
    kept.push({
      ...base,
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

/**
 * Filter a `LineSnapshot` strictly against `scope`, omitting ungranted
 * repositories and out-of-scope machine/fleet details from both individual
 * records and every derived aggregate count.
 */
export function filterLineSnapshotForViewer(
  line: LineSnapshot,
  scope: ViewerScope,
): LineSnapshot {
  const fleet = viewerSeesFleetResources(scope);
  const repos = line.repos
    .filter((repo) => viewerAllowsRepo(scope, repoSlugOf(repo)))
    .map((repo) => (fleet ? repo : { ...repo, path: "" }));
  const sessions = line.sessions
    .filter((session) => viewerAllowsRepo(scope, session.repo))
    .map((session) =>
      fleet ? session : { ...session, account: "", workspace: null },
    );
  const needs: LineNeed[] = line.needs
    .filter((need) => viewerAllowsRepo(scope, need.repo))
    .map((need) =>
      fleet
        ? need
        : {
            ...need,
            workspace: null,
            workspaces: [],
            notified:
              need.notified === null
                ? null
                : { ...need.notified, workspace: null },
          },
    );
  const queue = line.queue.filter((item) => viewerAllowsRepo(scope, item.repo));
  const ready = line.ready
    ?.filter((card) => viewerAllowsRepo(scope, card.repo))
    .map((card) => filterReadyCard(card, scope));
  const carried = line.carried?.filter((entry) =>
    viewerAllowsRepo(scope, entry.repo),
  );
  const parks = line.parks?.filter((park) =>
    viewerAllowsRepo(scope, park.repo),
  );
  const settled = line.settled?.filter((entry) =>
    viewerAllowsRepo(scope, entry.repo),
  );
  const answeredHolds = line.answeredHolds
    ?.map((hold) => filterAnsweredHold(hold, scope))
    .filter((hold): hold is LineAnsweredHold => hold !== null);
  const hosts =
    line.hosts === undefined
      ? undefined
      : filterHostsForViewer(line.hosts, scope);
  const visibleHostIds = new Set((hosts ?? []).map((h) => h.host));
  const hubHealth =
    line.hubHealth === undefined
      ? undefined
      : filterHubHealthForViewer(line.hubHealth, visibleHostIds, scope);
  const health =
    line.health === undefined
      ? undefined
      : filterHealthSummaryForViewer(line.health, scope);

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
    ...publicBase
  } = line;

  const filtered: LineSnapshot = {
    ...(fleet ? line : publicBase),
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
    ...(hosts === undefined ? {} : { hosts }),
    ...(hubHealth === undefined ? {} : { hubHealth }),
    ...(health === undefined ? {} : { health }),
  };

  return {
    ...filtered,
    summary: summarizeLine(filtered),
  };
}

/** Filter a host-local `LocalView` against `scope` (`null` when viewer lacks fleet/machine visibility). */
export function filterLocalViewForViewer(
  local: LocalView | null | undefined,
  scope: ViewerScope,
): LocalView | null {
  if (local == null) return null;
  if (!viewerSeesFleetResources(scope)) return null;
  if (scope.repositories === "all") return local;
  return {
    ...local,
    runs: local.runs.filter((run) => viewerAllowsRepo(scope, run.repo)),
  };
}

/** Filter `StateAnswer` strictly against `scope` before serialization. */
export function filterStateAnswerForViewer(
  answer: StateAnswer,
  scope: ViewerScope,
): StateAnswer {
  const fleet = viewerSeesFleetResources(scope);
  const { local: _local, localUnread: _localUnread, ...base } = answer;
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
  };
}

function rowBucket(row: LogRow): string {
  if (row.kind === "ended") return row.class;
  return row.class ?? `event: ${row.event}`;
}

/**
 * Filter `RowsAnswer` strictly against `scope`, recomputing `rows`, `counts`,
 * `total`, `options`, `recurring`, `logHasRows`, and `truncated` solely from
 * records the viewer is granted to read.
 */
export function filterRowsAnswerForViewer(
  answer: RowsAnswer,
  scope: ViewerScope,
  selectedClass?: string,
): RowsAnswer {
  const fleet = viewerSeesFleetResources(scope);
  const keptRows: LogRow[] = answer.rows
    .filter((row) => viewerAllowsRepo(scope, row.repo))
    .map(
      (row): LogRow =>
        fleet
          ? row
          : row.kind === "ended"
            ? { ...row, account: "" }
            : { ...row, account: null },
    );
  const counts: Record<string, number> = {};
  const repos = new Set<string>();
  const stages = new Set<string>();
  const accounts = new Set<string>();
  const classes = new Set<string>(
    answer.options.class.filter((bucket) => !bucket.startsWith("event: ")),
  );
  const causes = new Set<string>();
  const bys = new Set<string>();

  for (const row of keptRows) {
    repos.add(row.repo);
    stages.add(row.stage);
    if (fleet && row.account !== null) accounts.add(row.account);
    const bucket = rowBucket(row);
    classes.add(bucket);
    if (row.kind === "ended") {
      if (row.cause) causes.add(row.cause);
      bys.add(row.by ?? "none");
    }
    if (bucket !== HIDDEN_BUCKET || selectedClass === HIDDEN_BUCKET) {
      counts[bucket] = (counts[bucket] ?? 0) + 1;
    }
  }

  const recurring = answer.recurring.filter((entry) =>
    viewerAllowsRepo(scope, entry.repo),
  );

  return {
    ...answer,
    counts,
    total: keptRows.length,
    rows: keptRows,
    truncated: answer.truncated && keptRows.length > 0,
    options: {
      repo: [...repos].sort((a, b) => a.localeCompare(b)),
      stage: [...stages].sort((a, b) => a.localeCompare(b)),
      account: fleet ? [...accounts].sort((a, b) => a.localeCompare(b)) : [],
      class: [...classes],
      cause: [...causes].sort((a, b) => a.localeCompare(b)),
      by: [...bys].sort((a, b) => a.localeCompare(b)),
    },
    recurring,
    logHasRows: keptRows.length > 0,
  };
}
