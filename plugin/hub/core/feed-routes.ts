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
import { scopeProjection, scopeRecord, seesFleet } from "./feed-scope.ts";
import {
  decodeFeedCursor,
  encodeFeedCursor,
  type FeedCursorData,
  failFeed,
  filterHealthForGrant,
  okFeed,
  parseFeedCall,
  type WorldCursorHead,
} from "./feed-wire.ts";
import {
  overlayProjectionsForViewer,
  projectionsHaveLinearRefs,
  readWorldDelta,
  readWorldHeads,
  syncLineRecordEnvelopes,
  visibleWorldPartitions,
  type WorldDelta,
} from "./feed-world-load.ts";
import { hostPartition } from "./partitions.ts";
import type { HubResponse, RequestHandler } from "./serving.ts";
import type { UnitContext } from "./unit.ts";

/** Source-feed protocol version. */
const FEED_PROTOCOL = { major: 1, minor: 0 } as const;

/** The most changed rows of one host an answer carries. */
const MAX_CHANGE_ROWS_PER_HOST = 1_000;
/** Longest a `/feed` `changes` call may wait for a world or report advance. */
const MAX_FEED_WAIT_MS = 25_000;
/** Margin left before the request unit's deadline when answering a held `changes` call. */
const FEED_ANSWER_MARGIN_MS = 1_000;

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

function buildCursorForHosts(
  hosts: readonly ResolvedHost[],
  world?: Readonly<Record<string, WorldCursorHead>>,
): string {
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
    ...(world === undefined ? {} : { world }),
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
  const rawProjections: HostRepoProjection[] = [];
  const hostNames = new Map(
    hosts.map((host) => [host.enrollment.host, host.enrollment.request.name]),
  );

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
      rawProjections.push(proj);
    }
  }

  const worldHeads = await snapshotWorldHeads(
    options,
    context,
    grant,
    hosts,
    rawProjections,
  );
  if (!worldHeads.ok) return worldHeads;

  const overlaid = await overlayProjectionsForViewer(
    options.ports,
    context,
    grant,
    rawProjections,
  );
  if (!overlaid.ok) return overlaid;
  const projections = overlaid.value;
  const records: FeedRecordEnvelope[] = [];
  for (const proj of projections) {
    records.push(
      ...envelopesFromProjection(hostNames.get(proj.host) ?? proj.host, proj),
    );
  }

  return ok(
    okFeed({
      at: nowMs,
      foldVersion: FOLD_VERSION,
      viewer: { id: grant.viewer, repositories: grant.repositories },
      cursor: buildCursorForHosts(hosts, worldHeads.value),
      hosts: hosts.map((host) => toFeedHostInfo(grant, host)),
      projections,
      records,
      health: filterHealthForGrant(health, visibleIds, grant),
    }),
  );
}

/** Captures the visible world cursor before the snapshot reads its facts. */
async function snapshotWorldHeads(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  hosts: readonly ResolvedHost[],
  rawProjections: readonly HostRepoProjection[],
): Promise<Outcome<Readonly<Record<string, WorldCursorHead>>>> {
  // A later webhook may make this snapshot newer than its cursor, but cannot
  // make an update disappear between the snapshot and its following changes
  // request.
  const visibleProjections = seesFleet(grant)
    ? rawProjections
    : rawProjections.map((projection) => scopeProjection(grant, projection));
  const fleetHasLinear =
    seesFleet(grant) &&
    hosts.some((host) => host.enrollment.scope.queues.length > 0);
  const worldPlan = visibleWorldPartitions(hosts, {
    includeLinear:
      fleetHasLinear || projectionsHaveLinearRefs(visibleProjections),
  });
  return readWorldHeads(options.ports, context, worldPlan.partitions);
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
  const hosts: FeedHostInfo[] = [];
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
    projections: rebuilt.value.filter((proj) =>
      grantAllows(grant, proj.repository),
    ),
    scannedRevision,
    hasMore,
  });
}

function parseWaitMs(value: unknown): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : 0;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(Math.floor(num), MAX_FEED_WAIT_MS);
}

interface HostChangeBatch {
  readonly records: FeedRecordEnvelope[];
  readonly rawProjections: HostRepoProjection[];
  readonly seenHostRepos: Set<string>;
  readonly worldOnlyKeys: Set<string>;
  readonly scannedHosts: Record<
    string,
    { incarnation: string; revision: number }
  >;
  hasMore: boolean;
}

const MAX_NO_CHANGE_WAKES = 8;

async function includeLinearForChanges(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  hosts: readonly ResolvedHost[],
  nowMs: number,
): Promise<Outcome<boolean>> {
  const anyQueues = hosts.some(
    (host) => host.enrollment.scope.queues.length > 0,
  );
  if (seesFleet(grant) && anyQueues) return ok(true);
  for (const host of hosts) {
    const loaded = await loadHostProjections(
      options.ports,
      context,
      host,
      nowMs,
    );
    if (!loaded.ok) return loaded;
    const granted = loaded.value.filter((proj) =>
      grantAllows(grant, proj.repository),
    );
    if (projectionsHaveLinearRefs(granted)) return ok(true);
  }
  return ok(false);
}

type LoadedFeedContext =
  Awaited<ReturnType<typeof loadFeedContext>> extends Outcome<infer T>
    ? T
    : never;

async function handleResetChanges(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  ctx: LoadedFeedContext,
  reason: string,
): Promise<Outcome<HubResponse>> {
  const fleetHasLinear =
    seesFleet(grant) &&
    ctx.hosts.some((host) => host.enrollment.scope.queues.length > 0);
  const worldPlan = visibleWorldPartitions(ctx.hosts, {
    includeLinear: fleetHasLinear,
  });
  const worldHeads = await readWorldHeads(
    options.ports,
    context,
    worldPlan.partitions,
  );
  if (!worldHeads.ok) return worldHeads;
  return ok(
    okFeed({
      reset: true,
      reason,
      at: ctx.nowMs,
      cursor: buildCursorForHosts(ctx.hosts, worldHeads.value),
      hasMore: false,
      hosts: ctx.hosts.map((host) => toFeedHostInfo(grant, host)),
      records: [],
      projections: [],
      health: filterHealthForGrant(ctx.health, ctx.visibleIds, grant),
    }),
  );
}

async function collectHostChangeBatch(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  hosts: readonly ResolvedHost[],
  decoded: FeedCursorData,
  nowMs: number,
): Promise<Outcome<HostChangeBatch>> {
  const batch: HostChangeBatch = {
    records: [],
    rawProjections: [],
    seenHostRepos: new Set<string>(),
    worldOnlyKeys: new Set<string>(),
    scannedHosts: {},
    hasMore: false,
  };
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
    batch.records.push(...collected.value.records);
    for (const proj of collected.value.projections) {
      batch.rawProjections.push(proj);
      batch.seenHostRepos.add(`${proj.host}\0${proj.repository}`);
    }
    if (collected.value.hasMore) batch.hasMore = true;
    if (host.active !== null && collected.value.scannedRevision !== null) {
      batch.scannedHosts[host.enrollment.host] = {
        incarnation: host.active.incarnation,
        revision: collected.value.scannedRevision,
      };
    }
  }
  return ok(batch);
}

async function appendWorldChangedProjections(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  hosts: readonly ResolvedHost[],
  worldDelta: WorldDelta,
  nowMs: number,
  batch: HostChangeBatch,
): Promise<Outcome<void>> {
  if (!worldDelta.anyChanged) return ok(undefined);
  for (const host of hosts) {
    const affectedRepos = worldDelta.all
      ? host.repositories
      : host.repositories.filter((repo) =>
          worldDelta.repos.has(repo.trim().toLowerCase()),
        );
    if (affectedRepos.length === 0) continue;
    const loaded = await loadHostProjections(
      options.ports,
      context,
      { ...host, repositories: affectedRepos },
      nowMs,
    );
    if (!loaded.ok) return loaded;
    for (const proj of loaded.value) {
      const key = `${proj.host}\0${proj.repository}`;
      if (batch.seenHostRepos.has(key) || !grantAllows(grant, proj.repository))
        continue;
      batch.seenHostRepos.add(key);
      batch.worldOnlyKeys.add(key);
      batch.rawProjections.push(proj);
    }
  }
  return ok(undefined);
}

interface ChangesPassResult {
  readonly response: HubResponse;
  readonly changed: boolean;
  readonly watchPartitions: readonly string[];
  readonly scannedHosts: Record<
    string,
    { incarnation: string; revision: number }
  >;
  readonly worldHeads: Record<string, { log: string; seq: number }>;
}

async function evaluateChangesPass(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  ctx: LoadedFeedContext,
  decoded: FeedCursorData,
): Promise<Outcome<ChangesPassResult>> {
  const { nowMs, health, hosts, visibleIds } = ctx;
  const hostNames = new Map(
    hosts.map((host) => [host.enrollment.host, host.enrollment.request.name]),
  );
  const includeLinear = await includeLinearForChanges(
    options,
    context,
    grant,
    hosts,
    nowMs,
  );
  if (!includeLinear.ok) return includeLinear;
  const worldPlan = visibleWorldPartitions(hosts, {
    includeLinear: includeLinear.value,
  });
  const batchOut = await collectHostChangeBatch(
    options,
    context,
    grant,
    hosts,
    decoded,
    nowMs,
  );
  if (!batchOut.ok) return batchOut;
  const batch = batchOut.value;

  const worldDeltaOut = await readWorldDelta(
    options.ports,
    context,
    worldPlan.partitions,
    decoded.world,
    worldPlan.repoByPartition,
  );
  if (!worldDeltaOut.ok) return worldDeltaOut;
  const worldDelta = worldDeltaOut.value;
  const appended = await appendWorldChangedProjections(
    options,
    context,
    grant,
    hosts,
    worldDelta,
    nowMs,
    batch,
  );
  if (!appended.ok) return appended;

  const overlaid = await overlayProjectionsForViewer(
    options.ports,
    context,
    grant,
    batch.rawProjections,
    {
      keys: batch.worldOnlyKeys,
      dirtyTargetsByRepo: worldDelta.dirtyTargetsByRepo,
      dirtyLinearTargets: worldDelta.dirtyLinearTargets,
    },
  );
  if (!overlaid.ok) return overlaid;
  const projections = overlaid.value;
  const finalRecords = syncLineRecordEnvelopes(
    batch.records,
    projections,
    hostNames,
    batch.worldOnlyKeys,
  );
  const changed =
    finalRecords.length > 0 || projections.length > 0 || batch.hasMore;
  const response = okFeed({
    reset: false,
    at: nowMs,
    cursor: encodeFeedCursor({
      v: 1,
      foldVersion: FOLD_VERSION,
      hosts: batch.scannedHosts,
      world: worldDelta.heads,
    }),
    hasMore: batch.hasMore,
    hosts: hosts.map((host) => toFeedHostInfo(grant, host)),
    records: finalRecords,
    projections,
    health: filterHealthForGrant(health, visibleIds, grant),
  });
  return ok({
    response,
    changed,
    watchPartitions: [
      ...hosts.map((host) => hostPartition(host.enrollment.host)),
      ...worldPlan.partitions,
    ],
    scannedHosts: batch.scannedHosts,
    worldHeads: worldDelta.heads,
  });
}

function shouldKeepWaitingForChanges(input: {
  readonly pass: ChangesPassResult;
  readonly waitMs: number;
  readonly hasChangesPort: boolean;
  readonly lastWaitEnd: "moved" | "elapsed" | null;
  readonly nowMs: number;
  readonly untilAt: number;
  readonly aborted: boolean;
  readonly noChangeWakes: number;
}): boolean {
  return (
    !input.pass.changed &&
    input.waitMs > 0 &&
    input.hasChangesPort &&
    input.lastWaitEnd !== "elapsed" &&
    input.nowMs < input.untilAt &&
    !input.aborted &&
    input.noChangeWakes < MAX_NO_CHANGE_WAKES
  );
}

async function waitForNextChangesContext(input: {
  readonly options: FeedRouteOptions;
  readonly changesPort: NonNullable<FeedRouteOptions["ports"]["changes"]>;
  readonly context: UnitContext;
  readonly grant: ViewerGrant;
  readonly pass: ChangesPassResult;
  readonly untilAt: number;
  readonly noChangeWakes: number;
}): Promise<
  Outcome<{
    readonly ctx: LoadedFeedContext;
    readonly waitEnd: "moved" | "elapsed";
  }>
> {
  const { options, changesPort, context, grant, pass, untilAt, noChangeWakes } =
    input;
  const beforeWaitMs = options.ports.clock.now();
  const rawEnd = await changesPort.wait(context, pass.watchPartitions, untilAt);
  const waitEnd =
    rawEnd === "moved" &&
    options.ports.clock.now() <= beforeWaitMs &&
    noChangeWakes >= 2
      ? "elapsed"
      : rawEnd;
  const refreshed = await loadFeedContext(options, context, grant);
  if (!refreshed.ok) return refreshed;
  return ok({ ctx: refreshed.value, waitEnd });
}

async function runChangesLoop(input: {
  readonly options: FeedRouteOptions;
  readonly context: UnitContext;
  readonly grant: ViewerGrant;
  readonly decoded: FeedCursorData;
  readonly initialCtx: LoadedFeedContext;
  readonly waitMs: number;
}): Promise<Outcome<HubResponse>> {
  const { options, context, grant, decoded, waitMs } = input;
  const untilAt = Math.min(
    options.ports.clock.now() + waitMs,
    context.deadlineAt - FEED_ANSWER_MARGIN_MS,
  );
  let lastWaitEnd: "moved" | "elapsed" | null = null;
  let noChangeWakes = 0;
  let workingDecoded = decoded;
  let ctx = input.initialCtx;

  for (;;) {
    const pass = await evaluateChangesPass(
      options,
      context,
      grant,
      ctx,
      workingDecoded,
    );
    if (!pass.ok) return pass;
    const changesPort = options.ports.changes;
    const keepWaiting = shouldKeepWaitingForChanges({
      pass: pass.value,
      waitMs,
      hasChangesPort: changesPort !== undefined,
      lastWaitEnd,
      nowMs: options.ports.clock.now(),
      untilAt,
      aborted: context.signal.aborted,
      noChangeWakes,
    });
    if (!keepWaiting || changesPort === undefined)
      return ok(pass.value.response);

    workingDecoded = {
      ...workingDecoded,
      hosts: { ...workingDecoded.hosts, ...pass.value.scannedHosts },
      world: pass.value.worldHeads,
    };
    noChangeWakes += 1;
    const waited = await waitForNextChangesContext({
      options,
      changesPort,
      context,
      grant,
      pass: pass.value,
      untilAt,
      noChangeWakes,
    });
    if (!waited.ok) return waited;
    lastWaitEnd = waited.value.waitEnd;
    ctx = waited.value.ctx;
    const loopReset = resetReasonForCursor(decoded, ctx.hosts);
    if (loopReset !== null)
      return handleResetChanges(options, context, grant, ctx, loopReset);
  }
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
  const waitMs = parseWaitMs(params.waitMs);
  const decoded = decodeFeedCursor(since);
  const initialCtx = await loadFeedContext(options, context, grant);
  if (!initialCtx.ok) return initialCtx;

  const resetReason = resetReasonForCursor(decoded, initialCtx.value.hosts);
  if (resetReason !== null || decoded === null) {
    return handleResetChanges(
      options,
      context,
      grant,
      initialCtx.value,
      resetReason ?? "cursor could not be decoded",
    );
  }
  return runChangesLoop({
    options,
    context,
    grant,
    decoded,
    initialCtx: initialCtx.value,
    waitMs,
  });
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
