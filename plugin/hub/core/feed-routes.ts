/**
 * The hub's source-feed endpoint (`/feed`)
 * ([design/control-plane.md § One view of every host](../../../design/control-plane.md#one-view-of-every-host),
 * [design/dispatch-dashboard.md § The source feed](../../../design/dispatch-dashboard.md#the-source-feed-from-a-host-to-a-dashboard)).
 *
 * Served only on the feed listener (the front's Unix socket, or loopback
 * with `x-jig-front-secret`), never on the webhook tunnel or the host
 * protocol port. Every call requires a viewer identity named by the front
 * and a matching grant from `feed.grants`; every response is filtered
 * strictly to repositories that grant permits.
 *
 * Supported operations (`POST /feed` with `{ op, params? }`, or
 * `GET /feed?op=hello|snapshot`):
 * - `hello`: protocol version, hub metadata, visible hosts, filtered health
 * - `snapshot`: per-partition projections, record envelopes, cursor, health
 * - `changes`: incremental report records after `since` cursor (or `reset: true`)
 * - `log.rows`: bounded outcome rows across visible hosts
 * - `receipt.get`: one tick receipt across granted repositories
 * - `thread.get`: chronological thread folded from reported records
 */
import { dropped } from "../../shared/dropped.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";
import { isoFromMs } from "../../shared/time.ts";
import {
  redactFeedValue,
  sanitizeProjection,
  sanitizeReportBody,
  viewerScopeOf,
} from "./feed-redact.ts";
import {
  envelopesFromProjection,
  type FeedHostInfo,
  type FeedRecordEnvelope,
  type FeedThreadEntry,
  FOLD_VERSION,
  foldThreadEntries,
  type HostRepoProjection,
  PROJECTION_KINDS,
  type StampedThreadRow,
} from "./feed-fold.ts";
import {
  filterGrantRepositories,
  findViewerGrant,
  grantAllows,
  hostVisibleToGrant,
  type ViewerGrant,
} from "./feed-grants.ts";
import {
  readActiveIncarnation,
  readHostChanges,
  readHostOutcomes,
  readHostProjections,
  readHostReceipt,
  readHostThreadRecords,
  rebuildHostProjections,
} from "./feed-operations.ts";
import {
  decodeFeedCursor,
  encodeFeedCursor,
  type FeedCursorData,
  failFeed,
  filterHealthForGrant,
  okFeed,
  optionalBoundedLimit,
  optionalText,
  optionalWholeNumber,
  parseFeedCall,
  parseJsonBody,
} from "./feed-wire.ts";
import type { HealthReport } from "./health.ts";
import { type Enrollment, listHosts } from "./host-operations.ts";
import { repoSlug } from "./host-wire.ts";
import { DIRECTORY_PARTITION, hostPartition } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { HubResponse, RequestHandler } from "./serving.ts";
import type { UnitContext } from "./unit.ts";

/** Source-feed protocol version. */
const FEED_PROTOCOL = { major: 1, minor: 0 } as const;

/** Bounds on `/feed` queries. */
const MAX_CHANGE_ROWS_PER_HOST = 1_000;
const MAX_LOG_ROWS = 5_000;
const DEFAULT_LOG_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_THREAD_RECORDS_PER_HOST = 1_000;
const DEFAULT_THREAD_LIMIT = 200;

export interface FeedRouteOptions {
  readonly ports: Pick<HubPorts, "storage" | "clock" | "observability">;
  readonly grants: readonly ViewerGrant[];
  readonly version: string;
  readonly health: () => HealthReport;
}

type FeedPorts = FeedRouteOptions["ports"];

interface ResolvedHost {
  readonly enrollment: Enrollment;
  readonly repositories: readonly string[];
  readonly active: {
    readonly incarnation: string;
    readonly acknowledgement: number;
  } | null;
  readonly health: "green" | "stale";
  readonly lastReportAt: number | null;
  readonly capacity?:
    | import("../../dispatch/lib/dashboard-relay-contract.ts").HostHealthCapacity
    | null;
  readonly resources?:
    | import("../../dispatch/lib/dashboard-relay-contract.ts").HostHealthResources
    | null;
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
  const hostHealth = new Map<
    string,
    { health: "green" | "stale"; lastReportAt: number | null }
  >();
  for (const feed of health.feeds) {
    if (!feed.feed.startsWith("host:")) continue;
    const id = feed.feed.slice("host:".length);
    hostHealth.set(id, {
      health: feed.class,
      lastReportAt: feed.ageMs === null ? null : health.at - feed.ageMs,
    });
  }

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

function toFeedHostInfo(resolved: ResolvedHost): FeedHostInfo {
  return {
    host: resolved.enrollment.host,
    name: resolved.enrollment.request.name,
    incarnation: resolved.active?.incarnation ?? null,
    version: resolved.enrollment.request.version ?? null,
    repositories: resolved.repositories,
    lastReportAt: resolved.lastReportAt,
    health: resolved.health,
    ...(resolved.capacity == null ? {} : { capacity: resolved.capacity }),
    ...(resolved.resources == null ? {} : { resources: resolved.resources }),
  };
}

/**
 * Ensures each visible host's projections exist and match both its active
 * incarnation and `FOLD_VERSION`, rebuilding lazily only where needed.
 */
async function loadHostProjections(
  ports: FeedPorts,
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

interface FeedReadContext {
  readonly nowMs: number;
  readonly health: HealthReport;
  readonly hosts: readonly ResolvedHost[];
  readonly visibleIds: ReadonlySet<string>;
}

async function loadFeedContext(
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
      hosts: ctx.value.hosts.map(toFeedHostInfo),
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
  const scope = viewerScopeOf(grant);
  const fleet = grant.repositories === "all";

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
      const visible = sanitizeProjection(proj, scope, fleet);
      if (visible === null) continue;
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
      cursor: buildCursorForHosts(hosts),
      viewer: {
        id: grant.viewer,
        repositories: grant.repositories,
      },
      hosts: hosts.map(toFeedHostInfo),
      projections,
      records,
      health: filterHealthForGrant(health, visibleIds, grant),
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
  viewer: {
    readonly scope: ReturnType<typeof viewerScopeOf>;
    readonly fleet: boolean;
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
    const sanitized = sanitizeReportBody(
      row.kind,
      parsed.value,
      viewer.scope,
      viewer.fleet,
    );
    if (!sanitized.kept) return null;
    body = sanitized.body;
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

function visibleChangedProjections(
  rebuilt: readonly HostRepoProjection[],
  grant: ViewerGrant,
  scope: ReturnType<typeof viewerScopeOf>,
  fleet: boolean,
): HostRepoProjection[] {
  return rebuilt.flatMap((proj) => {
    if (!grantAllows(grant, proj.repository)) return [];
    const visible = sanitizeProjection(proj, scope, fleet);
    return visible === null ? [] : [visible];
  });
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

  const records: FeedRecordEnvelope[] = [];
  const changedRepos = new Set<string>();
  const scope = viewerScopeOf(grant);
  const fleet = grant.repositories === "all";
  const viewer = { scope, fleet };
  for (const row of rows.value) {
    if (!grantAllows(grant, row.repository)) continue;
    if (PROJECTION_KINDS.has(row.kind)) changedRepos.add(row.repository);
    const envelope = changeEnvelopeForRow(host, row, viewer);
    if (envelope !== null) records.push(envelope);
  }

  if (changedRepos.size === 0)
    return ok({ records, projections: [], scannedRevision, hasMore });
  const rebuilt = await options.ports.storage.run(
    context,
    partition,
    rebuildHostProjections,
    {
      host: host.enrollment.host,
      incarnation: host.active.incarnation,
      repositories: [...changedRepos],
      now: nowMs,
    },
  );
  if (!rebuilt.ok) return rebuilt;
  return ok({
    records,
    projections: visibleChangedProjections(rebuilt.value, grant, scope, fleet),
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
  const hostInfos = hosts.map(toFeedHostInfo);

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

interface CollectedOutcome {
  readonly reportedAt: number;
  readonly row: Record<string, unknown>;
}

async function collectOutcomesForHost(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  host: ResolvedHost,
  query: {
    readonly fromMs: number;
    readonly toMs: number;
    readonly limit: number;
    readonly repoFilter: string | null;
  },
): Promise<Outcome<CollectedOutcome[]>> {
  // The read narrows to what the viewer may see before its limit applies, so
  // other repositories' rows never push these out of the page unreported.
  const repositories =
    query.repoFilter !== null
      ? [query.repoFilter]
      : grant.repositories === "all"
        ? null
        : grant.repositories;
  const rows = await options.ports.storage.run(
    context,
    hostPartition(host.enrollment.host),
    readHostOutcomes,
    {
      fromMs: query.fromMs,
      toMs: query.toMs,
      limit: query.limit + 1,
      ...(repositories === null ? {} : { repositories }),
    },
  );
  if (!rows.ok) return rows;
  const out: CollectedOutcome[] = [];
  for (const item of rows.value) {
    if (!grantAllows(grant, item.repository)) continue;
    if (query.repoFilter !== null && item.repository !== query.repoFilter)
      continue;
    const obj = parseJsonBody(item.body);
    if (obj === null) continue;
    const row: Record<string, unknown> = {
      ...obj,
      host: host.enrollment.host,
      hostName: host.enrollment.request.name,
    };
    out.push({
      reportedAt: item.reportedAt,
      row:
        grant.repositories === "all"
          ? row
          : (redactFeedValue(row) as Record<string, unknown>),
    });
  }
  return ok(out);
}

async function handleLogRows(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  params: Record<string, unknown>,
): Promise<Outcome<HubResponse>> {
  const nowMs = options.ports.clock.now();
  const toMs = optionalWholeNumber(params.toMs, nowMs);
  const fromMs = optionalWholeNumber(
    params.fromMs,
    toMs - DEFAULT_LOG_WINDOW_MS,
  );
  const limit = optionalBoundedLimit(params.limit, MAX_LOG_ROWS, MAX_LOG_ROWS);
  const hostFilter = optionalText(params.host);
  const rawRepo = optionalText(params.repo);
  const repoFilter = rawRepo === null ? null : rawRepo.toLowerCase();

  if (repoFilter !== null && !grantAllows(grant, repoFilter))
    return ok(okFeed({ rows: [], total: 0, truncated: false }));

  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;

  const collected: CollectedOutcome[] = [];
  for (const host of ctx.value.hosts) {
    if (hostFilter !== null && host.enrollment.host !== hostFilter) continue;
    const rows = await collectOutcomesForHost(options, context, grant, host, {
      fromMs,
      toMs,
      limit,
      repoFilter,
    });
    if (!rows.ok) return rows;
    collected.push(...rows.value);
  }

  collected.sort((a, b) => {
    const aAt = typeof a.row.at === "string" ? a.row.at : "";
    const bAt = typeof b.row.at === "string" ? b.row.at : "";
    return bAt.localeCompare(aAt) || b.reportedAt - a.reportedAt;
  });

  return ok(
    okFeed({
      rows: collected.slice(0, limit).map((c) => c.row),
      total: collected.length,
      truncated: collected.length > limit,
    }),
  );
}

interface ReceiptAccum {
  startedAt: string;
  finishedAt: string;
  completed: boolean;
  apply: boolean;
  exitStatus: number;
  release: string | undefined;
  readonly repos: unknown[];
}

function mergeReceiptPart(
  accum: ReceiptAccum,
  obj: Record<string, unknown>,
): void {
  if (typeof obj.startedAt === "string" && accum.startedAt === "")
    accum.startedAt = obj.startedAt;
  if (typeof obj.finishedAt === "string" && accum.finishedAt === "")
    accum.finishedAt = obj.finishedAt;
  if (typeof obj.completed === "boolean")
    accum.completed = accum.completed && obj.completed;
  if (typeof obj.apply === "boolean") accum.apply = accum.apply || obj.apply;
  if (typeof obj.exitStatus === "number" && obj.exitStatus !== 0)
    accum.exitStatus = obj.exitStatus;
  if (typeof obj.release === "string" && accum.release === undefined)
    accum.release = obj.release;
  if (obj.repo !== undefined) accum.repos.push(obj.repo);
}

function assembleReceiptAnswer(
  host: ResolvedHost,
  runId: string,
  allowed: readonly { readonly body: string }[],
): Record<string, unknown> | null {
  const accum: ReceiptAccum = {
    startedAt: "",
    finishedAt: "",
    completed: true,
    apply: false,
    exitStatus: 0,
    release: undefined,
    repos: [],
  };
  let parsedParts = 0;
  for (const item of allowed) {
    const obj = parseJsonBody(item.body);
    if (obj !== null) {
      parsedParts += 1;
      mergeReceiptPart(accum, obj);
    }
  }
  if (parsedParts === 0) return null;
  return {
    host: host.enrollment.host,
    hostName: host.enrollment.request.name,
    runId,
    startedAt: accum.startedAt,
    finishedAt: accum.finishedAt,
    completed: accum.completed,
    apply: accum.apply,
    exitStatus: accum.exitStatus,
    ...(accum.release === undefined ? {} : { release: accum.release }),
    repos: accum.repos,
  };
}

async function handleReceiptGet(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  params: Record<string, unknown>,
): Promise<Outcome<HubResponse>> {
  const runId = optionalText(params.run);
  if (runId === null)
    return ok(
      failFeed(400, "invalid-params", "receipt.get requires a non-empty run"),
    );
  const hostFilter = optionalText(params.host);
  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;

  for (const host of ctx.value.hosts) {
    if (hostFilter !== null && host.enrollment.host !== hostFilter) continue;
    const rows = await options.ports.storage.run(
      context,
      hostPartition(host.enrollment.host),
      readHostReceipt,
      { runId },
    );
    if (!rows.ok) return rows;
    const allowed = rows.value.filter((r) => grantAllows(grant, r.repository));
    if (allowed.length === 0) continue;
    const assembled = assembleReceiptAnswer(host, runId, allowed);
    if (assembled === null) continue;
    return ok(okFeed(assembled));
  }

  return ok(
    failFeed(404, "no-receipt", `no receipt ${runId} is held for this viewer`),
  );
}

interface ParsedThreadQuery {
  readonly repo: string;
  readonly pr: number | null;
  readonly item: string | null;
  readonly limit: number;
  readonly hostFilter: string | null;
}

function parseThreadQuery(
  grant: ViewerGrant,
  params: Record<string, unknown>,
): ParsedThreadQuery | HubResponse {
  const repo = typeof params.repo === "string" ? repoSlug(params.repo) : null;
  if (repo === null)
    return failFeed(
      400,
      "invalid-params",
      "thread.get requires a valid owner/name repo",
    );
  if (!grantAllows(grant, repo))
    return failFeed(
      403,
      "repository-refused",
      `this viewer's grant does not cover ${repo}`,
    );
  const pr =
    typeof params.pr === "number" &&
    Number.isSafeInteger(params.pr) &&
    params.pr > 0
      ? params.pr
      : null;
  const item = optionalText(params.item);
  if (pr === null && item === null)
    return failFeed(400, "invalid-params", "thread.get requires pr or item");
  return {
    repo,
    pr,
    item,
    limit: optionalBoundedLimit(
      params.limit,
      DEFAULT_THREAD_LIMIT,
      MAX_THREAD_RECORDS_PER_HOST,
    ),
    hostFilter: optionalText(params.host),
  };
}

async function handleThreadGet(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  params: Record<string, unknown>,
): Promise<Outcome<HubResponse>> {
  const query = parseThreadQuery(grant, params);
  if ("status" in query) return ok(query);

  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;

  const rows: StampedThreadRow[] = [];
  for (const host of ctx.value.hosts) {
    if (host.active === null) continue;
    if (query.hostFilter !== null && host.enrollment.host !== query.hostFilter)
      continue;
    if (!host.repositories.includes(query.repo)) continue;
    const read = await options.ports.storage.run(
      context,
      hostPartition(host.enrollment.host),
      readHostThreadRecords,
      {
        incarnation: host.active.incarnation,
        repository: query.repo,
        limit: MAX_THREAD_RECORDS_PER_HOST,
      },
    );
    if (!read.ok) return read;
    for (const r of read.value) {
      rows.push({
        ...r,
        host: host.enrollment.host,
        hostName: host.enrollment.request.name,
      });
    }
  }

  const allEntries: FeedThreadEntry[] = foldThreadEntries(rows, {
    pr: query.pr,
    item: query.item,
  });
  const truncated = allEntries.length > query.limit;
  const entries = truncated
    ? allEntries.slice(allEntries.length - query.limit)
    : allEntries;
  return ok(
    okFeed({
      repo: query.repo,
      pr: query.pr,
      item: query.item,
      entries,
      truncated,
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
