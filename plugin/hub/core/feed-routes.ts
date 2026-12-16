/**
 * The hub's source-feed endpoint (`/feed`)
 * ([design/control-plane.md § One view of every host](../../../design/control-plane.md#one-view-of-every-host),
 * [design/dispatch-dashboard.md § The source feed](../../../design/dispatch-dashboard.md#the-source-feed-from-a-host-to-a-dashboard)).
 *
 * Served only on the feed listener (the front's Unix socket, or loopback
 * with `x-jig-front-secret`), never on the webhook tunnel or the host
 * protocol port. Every call requires a viewer identity named by the front
 * and a matching grant from `feed.grants`; every response is filtered
 * strictly to repositories that grant permits, and a grant that lists
 * repositories reads their public facts only (`feed-scope.ts`).
 *
 * Supported operations (`POST /feed` with `{ op, params? }`, or
 * `GET /feed?op=hello|snapshot`):
 * - `hello`: protocol version, hub metadata, visible hosts, filtered health
 * - `snapshot`: per-partition projections, record envelopes, cursor, health
 * - `changes`: incremental report records after `since` cursor (or `reset: true`)
 * - `log.rows`: bounded outcome rows across visible hosts
 * - `receipt.get`: one tick receipt, for a grant of `all`
 * - `thread.get`: chronological thread folded from reported records
 */
import { dropped } from "../../shared/dropped.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import {
  type FeedRouteOptions,
  loadFeedContext,
  type ResolvedHost,
  toFeedHostInfo,
} from "./feed-context.ts";
import {
  envelopesFromProjection,
  type FeedHostInfo,
  type FeedRecordEnvelope,
  FOLD_VERSION,
  type HostRepoProjection,
  PROJECTION_KINDS,
} from "./feed-fold.ts";
import type { HostCapacity } from "../../dispatch/lib/line-evidence-contract.ts";
import {
  findViewerGrant,
  grantAllows,
  type ViewerGrant,
} from "./feed-grants.ts";
import {
  type HostChangeRow,
  readHostChanges,
  readHostProjections,
  rebuildHostProjections,
} from "./feed-operations.ts";
import {
  handleLogRows,
  handleReceiptGet,
  handleThreadGet,
} from "./feed-records.ts";
import { scopeProjection, scopeRecord } from "./feed-scope.ts";
import {
  decodeFeedCursor,
  encodeFeedCursor,
  type FeedCursorData,
  failFeed,
  filterHealthForGrant,
  okFeed,
  parseFeedCall,
} from "./feed-wire.ts";
import { hostPartition } from "./partitions.ts";
import type { HubResponse, RequestHandler } from "./serving.ts";
import type { UnitContext } from "./unit.ts";

/** Source-feed protocol version. */
const FEED_PROTOCOL = { major: 1, minor: 0 } as const;

/** The most changed rows of one host an answer carries. */
const MAX_CHANGE_ROWS_PER_HOST = 1_000;

/**
 * Ensures each visible host's projections exist and match both its active
 * incarnation and `FOLD_VERSION`, rebuilding lazily only where needed.
 */
async function loadHostProjections(
  ports: FeedRouteOptions["ports"],
  context: UnitContext,
  host: ResolvedHost,
  nowMs: number,
): Promise<Outcome<readonly HostRepoProjection[]>> {
  if (host.active === null || host.repositories.length === 0) return ok([]);
  const partition = hostPartition(host.enrollment.host);
  const cached = await ports.storage.run(
    context,
    partition,
    readHostProjections,
    {
      repositories: host.repositories,
    },
  );
  if (!cached.ok) return cached;

  const byRepo = new Map(cached.value.map((p) => [p.repository, p]));
  const staleRepos: string[] = [];
  for (const repo of host.repositories) {
    const proj = byRepo.get(repo);
    if (
      proj === undefined ||
      proj.foldVersion !== FOLD_VERSION ||
      proj.incarnation !== host.active.incarnation
    ) {
      staleRepos.push(repo);
    }
  }
  if (staleRepos.length === 0) return cached;

  const rebuilt = await ports.storage.run(
    context,
    partition,
    rebuildHostProjections,
    {
      host: host.enrollment.host,
      incarnation: host.active.incarnation,
      repositories: staleRepos,
      now: nowMs,
    },
  );
  if (!rebuilt.ok) return rebuilt;
  for (const repo of staleRepos) byRepo.delete(repo);
  for (const proj of rebuilt.value) byRepo.set(proj.repository, proj);
  return ok(
    host.repositories
      .map((repo) => byRepo.get(repo))
      .filter((p): p is HostRepoProjection => p !== undefined),
  );
}

function buildCursorForHosts(hosts: readonly ResolvedHost[]): string {
  const cursorHosts: Record<string, { incarnation: string; revision: number }> =
    {};
  for (const host of hosts) {
    if (host.active !== null) {
      cursorHosts[host.enrollment.host] = {
        incarnation: host.active.incarnation,
        revision: host.active.acknowledgement,
      };
    }
  }
  return encodeFeedCursor({
    v: 1,
    foldVersion: FOLD_VERSION,
    hosts: cursorHosts,
  });
}

function resetReasonForCursor(
  decoded: FeedCursorData | null,
  hosts: readonly ResolvedHost[],
): string | null {
  if (decoded === null) return "cursor could not be decoded";
  if (decoded.foldVersion !== FOLD_VERSION)
    return "fold library version changed";
  for (const host of hosts) {
    if (host.active === null) continue;
    const prev = decoded.hosts[host.enrollment.host];
    if (prev !== undefined && prev.incarnation !== host.active.incarnation)
      return `host ${host.enrollment.host} started a new incarnation`;
  }
  return null;
}

async function handleHello(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
): Promise<Outcome<HubResponse>> {
  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;
  return ok(
    okFeed({
      protocol: FEED_PROTOCOL,
      hub: {
        version: options.version,
        foldVersion: FOLD_VERSION,
        now: ctx.value.nowMs,
      },
      viewer: {
        id: grant.viewer,
        repositories: grant.repositories,
      },
      hosts: ctx.value.hosts.map((host) => toFeedHostInfo(grant, host)),
      health: filterHealthForGrant(
        ctx.value.health,
        ctx.value.visibleIds,
        grant,
      ),
    }),
  );
}

async function handleSnapshot(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
): Promise<Outcome<HubResponse>> {
  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;
  const { nowMs, health, hosts, visibleIds } = ctx.value;
  const projections: HostRepoProjection[] = [];
  const records: FeedRecordEnvelope[] = [];

  for (const host of hosts) {
    const loaded = await loadHostProjections(
      options.ports,
      context,
      host,
      nowMs,
    );
    if (!loaded.ok) return loaded;
    for (const proj of loaded.value) {
      if (!grantAllows(grant, proj.repository)) continue;
      const visible = scopeProjection(grant, proj);
      projections.push(visible);
      records.push(
        ...envelopesFromProjection(host.enrollment.request.name, visible),
      );
    }
  }

  return ok(
    okFeed({
      at: nowMs,
      foldVersion: FOLD_VERSION,
      viewer: { id: grant.viewer, repositories: grant.repositories },
      cursor: buildCursorForHosts(hosts),
      hosts: hosts.map((host) => toFeedHostInfo(grant, host)),
      projections,
      records,
      health: filterHealthForGrant(health, visibleIds, grant),
    }),
  );
}

/** A host's slots from its newest repository line; `undefined` when that line carries none. */
function newestCapacity(
  projections: readonly HostRepoProjection[],
): HostCapacity | undefined {
  let newest = Number.NEGATIVE_INFINITY;
  let slots: HostCapacity | undefined;
  for (const projection of projections) {
    const line = projection.line;
    if (line === null) continue;
    const finished = parseMs(line.finishedAt);
    if (!Number.isFinite(finished) || finished < newest) continue;
    if (finished > newest) {
      newest = finished;
      slots = line.capacity;
    } else if (slots === undefined && line.capacity !== undefined) {
      slots = line.capacity;
    }
  }
  return slots;
}

/** The visible hosts' slots alone, for `GET /health`; no projection or record is sent. */
async function handleHostCapacity(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  params: Record<string, unknown>,
): Promise<Outcome<HubResponse>> {
  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;
  const asked = params.host;
  const hostFilter =
    typeof asked === "string" && asked.trim() !== "" ? asked.trim() : null;
  const fleet = grant.repositories === "all";
  const hosts: Array<FeedHostInfo & { capacity?: HostCapacity }> = [];
  for (const host of ctx.value.hosts) {
    if (hostFilter !== null && host.enrollment.host !== hostFilter) continue;
    let capacity: HostCapacity | undefined;
    if (fleet && host.repositories.length > 0) {
      const loaded = await loadHostProjections(
        options.ports,
        context,
        host,
        ctx.value.nowMs,
      );
      if (!loaded.ok) return loaded;
      capacity = newestCapacity(loaded.value);
    }
    hosts.push({
      ...toFeedHostInfo(grant, host),
      ...(capacity === undefined ? {} : { capacity }),
    });
  }
  return ok(
    okFeed({
      viewer: { id: grant.viewer, repositories: grant.repositories },
      hosts,
    }),
  );
}

function changeEnvelopeForRow(
  host: ResolvedHost,
  row: {
    readonly incarnation: string;
    readonly repository: string;
    readonly kind: string;
    readonly key: string;
    readonly generation: number;
    readonly revision: number;
    readonly reportedAt: number;
    readonly body: string | null;
  },
): FeedRecordEnvelope | null {
  let body: unknown = null;
  if (row.body !== null) {
    const parsed = attempt("json", "unreadable report body", (): unknown =>
      JSON.parse(row.body as string),
    );
    if (!parsed.ok) {
      dropped(
        parsed.failure.cause ?? parsed.failure,
        "unreadable stored report JSON skipped in /feed changes",
      );
      return null;
    }
    body = parsed.value;
  }
  return {
    host: host.enrollment.host,
    hostName: host.enrollment.request.name,
    incarnation: row.incarnation,
    repository: row.repository,
    kind: row.kind,
    key: row.key,
    generation: row.generation,
    revision: row.revision,
    at: isoFromMs(row.reportedAt),
    visibility: "public",
    body,
  };
}

/** The changed rows this viewer may read, and the granted repositories whose projection they change. */
function visibleChanges(
  grant: ViewerGrant,
  host: ResolvedHost,
  rows: readonly HostChangeRow[],
): { records: FeedRecordEnvelope[]; changedRepos: string[] } {
  const granted = rows.filter((row) => grantAllows(grant, row.repository));
  return {
    records: granted.flatMap((row) => {
      const envelope = changeEnvelopeForRow(host, row);
      return envelope === null ? [] : (scopeRecord(grant, envelope) ?? []);
    }),
    changedRepos: [
      ...new Set(
        granted
          .filter((row) => PROJECTION_KINDS.has(row.kind))
          .map((row) => row.repository),
      ),
    ],
  };
}

async function collectChangesForHost(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  host: ResolvedHost,
  afterRevision: number,
  nowMs: number,
): Promise<
  Outcome<{
    records: FeedRecordEnvelope[];
    projections: HostRepoProjection[];
    scannedRevision: number | null;
    hasMore: boolean;
  }>
> {
  if (host.active === null)
    return ok({
      records: [],
      projections: [],
      scannedRevision: null,
      hasMore: false,
    });
  if (host.active.acknowledgement <= afterRevision)
    return ok({
      records: [],
      projections: [],
      scannedRevision: host.active.acknowledgement,
      hasMore: false,
    });

  const partition = hostPartition(host.enrollment.host);
  const rows = await options.ports.storage.run(
    context,
    partition,
    readHostChanges,
    {
      incarnation: host.active.incarnation,
      afterRevision,
      limit: MAX_CHANGE_ROWS_PER_HOST,
    },
  );
  if (!rows.ok) return rows;

  const hasMore = rows.value.length === MAX_CHANGE_ROWS_PER_HOST;
  const lastRow = rows.value[rows.value.length - 1];
  const scannedRevision =
    hasMore && lastRow !== undefined
      ? lastRow.revision
      : host.active.acknowledgement;

  const { records, changedRepos } = visibleChanges(grant, host, rows.value);
  if (changedRepos.length === 0)
    return ok({ records, projections: [], scannedRevision, hasMore });
  const rebuilt = await options.ports.storage.run(
    context,
    partition,
    rebuildHostProjections,
    {
      host: host.enrollment.host,
      incarnation: host.active.incarnation,
      repositories: changedRepos,
      now: nowMs,
    },
  );
  if (!rebuilt.ok) return rebuilt;
  return ok({
    records,
    projections: rebuilt.value.map((proj) => scopeProjection(grant, proj)),
    scannedRevision,
    hasMore,
  });
}

async function handleChanges(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  params: Record<string, unknown>,
): Promise<Outcome<HubResponse>> {
  const since = params.since;
  if (typeof since !== "string" || since === "")
    return ok(
      failFeed(400, "invalid-params", "changes requires a since cursor"),
    );
  const decoded = decodeFeedCursor(since);
  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;
  const { nowMs, health, hosts, visibleIds } = ctx.value;
  const filteredHealth = filterHealthForGrant(health, visibleIds, grant);
  const hostInfos = hosts.map((host) => toFeedHostInfo(grant, host));

  const resetReason = resetReasonForCursor(decoded, hosts);
  if (resetReason !== null || decoded === null) {
    return ok(
      okFeed({
        reset: true,
        reason: resetReason ?? "cursor could not be decoded",
        at: nowMs,
        cursor: buildCursorForHosts(hosts),
        hasMore: false,
        hosts: hostInfos,
        records: [],
        projections: [],
        health: filteredHealth,
      }),
    );
  }

  const records: FeedRecordEnvelope[] = [];
  const projections: HostRepoProjection[] = [];
  const scannedHosts: Record<
    string,
    { incarnation: string; revision: number }
  > = {};
  let hasMore = false;
  for (const host of hosts) {
    const afterRevision = decoded.hosts[host.enrollment.host]?.revision ?? 0;
    const collected = await collectChangesForHost(
      options,
      context,
      grant,
      host,
      afterRevision,
      nowMs,
    );
    if (!collected.ok) return collected;
    records.push(...collected.value.records);
    projections.push(...collected.value.projections);
    if (collected.value.hasMore) hasMore = true;
    if (host.active !== null && collected.value.scannedRevision !== null) {
      scannedHosts[host.enrollment.host] = {
        incarnation: host.active.incarnation,
        revision: collected.value.scannedRevision,
      };
    }
  }

  return ok(
    okFeed({
      reset: false,
      at: nowMs,
      cursor: encodeFeedCursor({
        v: 1,
        foldVersion: FOLD_VERSION,
        hosts: scannedHosts,
      }),
      hasMore,
      hosts: hostInfos,
      records,
      projections,
      health: filteredHealth,
    }),
  );
}

/**
 * The `/feed` handler mounted on the hub's `feed` listener.
 */
export function feedRoute(options: FeedRouteOptions): RequestHandler {
  return async (context, request) => {
    const viewer = request.viewer;
    if (viewer === undefined || viewer === null)
      return ok(
        failFeed(
          401,
          "viewer-required",
          "the private-network front did not name a viewer",
        ),
      );
    if (viewer === "")
      return ok(
        failFeed(
          403,
          "viewer-ambiguous",
          "conflicting viewer identity headers were supplied",
        ),
      );
    const grant = findViewerGrant(options.grants, viewer);
    if (grant === null)
      return ok(
        failFeed(
          403,
          "viewer-refused",
          `viewer ${viewer} has no grant in the hub's settings`,
        ),
      );

    const parsed = parseFeedCall(request);
    if ("status" in parsed) return ok(parsed);

    switch (parsed.op) {
      case "hello":
        return handleHello(options, context, grant);
      case "snapshot":
        return handleSnapshot(options, context, grant);
      case "host.capacity":
        return handleHostCapacity(options, context, grant, parsed.params);
      case "changes":
        return handleChanges(options, context, grant, parsed.params);
      case "log.rows":
        return handleLogRows(options, context, grant, parsed.params);
      case "receipt.get":
        return handleReceiptGet(options, context, grant, parsed.params);
      case "thread.get":
        return handleThreadGet(options, context, grant, parsed.params);
      default:
        return ok(
          failFeed(404, "unknown-op", `unknown feed operation: ${parsed.op}`),
        );
    }
  };
}
