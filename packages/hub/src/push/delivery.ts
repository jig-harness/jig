import {
  activeReviewerAlarm,
  ingestReviewerAlarms,
  notificationBatches,
} from "./reviewer-alarms.ts";
// Scope: non-blocking background Web Push delivery worker.
// Wakes on Hub decisions, reads only incrementally changed work IDs from
// `stream_delta` (never scanning all items per send), persists bounded pending
// deliveries atomically with its cursor, coalesces bursts into a single summary
// notification, re-verifies live Hub readiness, subscription version, viewer
// grant (`work.read` + repos + host visibility), and live work state right
// before the outbound socket write, and cancels in-flight unsent sends on
// revocation, logout, or unsubscribe.
import {
  countLoopRead,
  measureLoopWork,
  observeLoopPass,
} from "../adapters/loop-stalls.ts";
import {
  type GrantReader,
  grantReader,
  visibleHosts,
} from "../adapters/viewer/recovered-directory.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { HubClock } from "../core/clock.ts";
import {
  holdsOn,
  readsFleet,
  repositoriesWith,
} from "../core/viewer/access.ts";
import type { GroupAccess } from "../core/viewer/group-access.ts";
import type { LiveViewerGrant } from "../core/viewer/ports.ts";
import type { SourcesConfig } from "../program/sources-config.ts";
import { FEED_DECISIONS } from "../storage/feed-changes.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { SharedPullOpenings } from "../storage/publication.ts";
import type { PushTransitionKeys } from "../storage/push-seed.ts";
import { encryptWebPush, validatePushKeys } from "./crypto.ts";
import {
  type DeltaScan,
  groupByKey,
  drainWithin,
  InFlightTracker,
  keepTransitionsAfter,
  yieldTurn,
  lapsedWork,
  type OpeningsReader,
  newScan,
  openingsReader,
  scanChangedWork,
} from "./delivery-state.ts";
import { buildPushPayload, type PushCandidateEvent } from "./events.ts";
import {
  createPushSeed,
  inspectPushWork,
  pushWorkScope,
  type PushWorkScope,
  refreshReadyPulls,
} from "./seed.ts";
import {
  type PushStore,
  type StoredPendingPush,
  type StoredPushSubscription,
  subscriptionLapsed,
} from "./store.ts";
import {
  ingestTokenAlarms,
  canSeeTokenAlarm,
  isTokenAlarmCurrent,
  ownerIdOfTokenWork,
  ownerReposMap,
} from "./token-alarms.ts";
import type { PushSendOutcome, PushTransport } from "./transport.ts";
import { signVapidAuthorization, type VapidKeyPair } from "./vapid.ts";

const DEFAULT_COALESCE_MS = 150;
const RETRY_SWEEP_MS = 30_000;
const MAX_CONCURRENCY = 4;
const DEFAULT_TRANSIENT_RETRY_MS = 60_000;
const YIELD_EVERY_ITEMS = 32;

export interface PushDeliveryStorage
  extends Pick<
      RecoveredHubStorage,
      | "feedPosition"
      | "changedWorkSince"
      | "openPullIds"
      | "withPushSeedBoundary"
      | "pushSeedBoundary"
      | "clearPushSeedBoundary"
      | "keepPushTransitions"
      | "pushTransitionsSince"
      | "pushTransitionsAfter"
      | "workItem"
      | "openedPullsIn"
      | "escalatedEffectsOf"
      | "mergeWishOf"
      | "findViewer"
      | "admitsViewer"
      | "findSession"
      | "enrollments"
      | "onDecision"
      | "serving"
      | "ready"
    >,
    Partial<Pick<RecoveredHubStorage, "reviewerHealth">> {}

export interface PushDeliveryOptions {
  readonly instanceId: string;
  readonly dashboardOrigin: string;
  readonly vapid: VapidKeyPair;
  readonly storage: PushDeliveryStorage;
  readonly store: PushStore;
  readonly transport: PushTransport;
  readonly repositories: readonly BoundRepository[];
  readonly sources?: SourcesConfig;
  /** What the running mapping gives the provider's groups. */
  readonly groups?: GroupAccess | undefined;
  readonly clock: HubClock;
  readonly coalesceMs?: number;
  /** How long a device subscribed through a trusted front may stay unseen. */
  readonly frontTermMs: number;
  readonly onDefect?: (phase: string) => void;
}

export interface PushDeliveryHandle extends AsyncDisposable {
  /** Triggers an immediate coalesced drain (used in tests and on wake). */
  flush(): Promise<void>;
  /** Aborts any in-flight unsent sends for `viewer` immediately. */
  cancelViewer(viewer: string): void;
  /** Aborts any in-flight unsent sends for one `subscriptionId` immediately. */
  cancelSubscription(subscriptionId: string): void;
  /** Stops new sends and waits for dispatched sends to settle; after
   * `budgetMs`, aborts them as after a deadline. */
  stop(budgetMs?: number): Promise<void>;
}

type ViewerEligibility =
  | { readonly kind: "ok"; readonly viewer: LiveViewerGrant }
  | { readonly kind: "defer" }
  | { readonly kind: "invalid" };

/** Whom this device's notices are for, while they may read any work: with the
 * group part of the session that subscribed the device. */
function pushViewerOf(
  grantOf: GrantReader,
  { viewer, sessionHash }: StoredPushSubscription,
  nowMs: number,
): LiveViewerGrant | undefined {
  const grant = grantOf(viewer, sessionHash ?? undefined);
  return grant &&
    grant.expiresAtMs > nowMs &&
    grant.capabilities.includes("work.read") &&
    repositoriesWith(grant, "work.read").length > 0
    ? grant
    : undefined;
}

function checkViewerEligibility(
  { storage, grantOf }: Pick<InspectionEnv, "storage" | "grantOf">,
  sub: StoredPushSubscription,
  frontTermMs: number,
  nowMs: number,
): ViewerEligibility {
  if (subscriptionLapsed(sub, frontTermMs, nowMs)) return { kind: "invalid" };
  const viewer = pushViewerOf(grantOf, sub, nowMs);
  if (!viewer) return { kind: "invalid" };
  if (sub.sessionHash !== null && !storage.findSession(sub.sessionHash)) {
    return { kind: "invalid" };
  }
  // If directory grant is active and valid but work snapshot revision lags
  // behind (`grantViewer` before `propagateGrant`), defer instead of deleting.
  if (!storage.admitsViewer(sub.viewer, viewer.grantRevision)) {
    return { kind: "defer" };
  }
  return { kind: "ok", viewer };
}

function canSeeEvent(
  storage: PushDeliveryStorage,
  viewer: LiveViewerGrant,
  event: Pick<PushCandidateEvent, "repoId" | "requiresHostId">,
): boolean {
  const { repoId, requiresHostId } = event;
  if (!holdsOn(viewer, "work.read", repoId)) return false;
  if (requiresHostId === undefined) return true;
  // A part shows its hosts only beside its own repositories.
  return viewer.parts
    ? viewer.parts.some(
        (part) =>
          readsFleet(part) &&
          part.repositories.includes(repoId) &&
          part.visibleHostIds.includes(requiresHostId),
      )
    : visibleHosts(storage, viewer).includes(requiresHostId);
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  onError?: () => void,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (next < items.length) {
        const item = items[next++];
        if (item === undefined) continue;
        try {
          await worker(item);
        } catch {
          onError?.();
        }
      }
    }),
  );
}

interface InspectionEnv extends PushWorkScope {
  readonly storage: PushDeliveryStorage;
  readonly grantOf: GrantReader;
  readonly store: PushStore;
  /** Names of the Hub's own repositories by stable ID, for alarms about a
   * repository rather than a work item. */
  readonly repoNames: ReadonlyMap<string, string>;
  readonly ownerRepos: ReadonlyMap<string, readonly string[]>;
}

function inspectOneWork(
  env: InspectionEnv,
  workId: string,
  serial: number,
  nowMs: number,
  sharedOpenings?: SharedPullOpenings,
): readonly PushCandidateEvent[] {
  const found = inspectPushWork(
    env.storage,
    env,
    workId,
    serial,
    nowMs,
    sharedOpenings,
  );
  const ready = found?.readyPull;
  if (ready?.expiresAtMs != null)
    env.store.setReadyPull(workId, ready.repoId, ready.expiresAtMs);
  else if (workId.startsWith("pull:")) env.store.clearReadyPull(workId);
  return found?.events ?? [];
}

function inspectDeltaWork(
  env: InspectionEnv,
  work: ReadonlyMap<string, number>,
  nowMs: number,
  openings: OpeningsReader,
): readonly PushCandidateEvent[] {
  const sharedOpenings = openings.for(work.keys());
  const events: PushCandidateEvent[] = [];
  for (const [workId, serial] of work) {
    events.push(
      ...inspectOneWork(env, workId, serial, nowMs, sharedOpenings.get(workId)),
    );
  }
  return events;
}

function revalidatePendingItem(
  env: InspectionEnv,
  sub: StoredPushSubscription,
  viewer: LiveViewerGrant,
  item: StoredPendingPush,
  liveByWork: Map<string, readonly PushCandidateEvent[]>,
  nowMs: number,
  sharedOpenings?: ReadonlyMap<string, SharedPullOpenings>,
): PushCandidateEvent | undefined {
  if (!sub.eventKinds.includes(item.kind)) return undefined;
  if (item.kind === "reviewer-silent")
    return activeReviewerAlarm(env, viewer, item) ? item : undefined;
  if (item.kind === "token-renewal") {
    const ownerId = ownerIdOfTokenWork(item.workId);
    if (
      !ownerId ||
      !canSeeTokenAlarm(viewer, item.workId, env.ownerRepos) ||
      !isTokenAlarmCurrent(env.store.tokenAlarmState(ownerId), item.dedupKey)
    )
      return undefined;
    return {
      workId: item.workId,
      kind: item.kind,
      dedupKey: item.dedupKey,
      repoId: item.repoId,
      path: item.path,
      serial: item.serial,
      ...(item.alert ? { alert: item.alert } : {}),
    };
  }
  if (item.serial <= sub.subscribedSerial) return undefined;
  let currentEvents = liveByWork.get(item.workId);
  if (currentEvents === undefined) {
    currentEvents = inspectOneWork(
      env,
      item.workId,
      item.serial,
      nowMs,
      sharedOpenings?.get(item.workId),
    );
    liveByWork.set(item.workId, currentEvents);
  }
  const matched = currentEvents.find(
    (candidate) => candidate.dedupKey === item.dedupKey,
  );
  return matched && canSeeEvent(env.storage, viewer, matched)
    ? matched
    : undefined;
}

/** Re-verifies every pending candidate against CURRENT Hub work ownership and
 * live state, dropping stale, moved, deleted, or already-delivered candidates. */
function revalidatePending(
  env: InspectionEnv,
  sub: StoredPushSubscription,
  viewer: LiveViewerGrant,
  pending: readonly StoredPendingPush[],
  nowMs: number,
  openingsReader?: OpeningsReader,
): {
  readonly live: readonly PushCandidateEvent[];
  readonly dropKeys: readonly string[];
} {
  const { store } = env;
  const liveByWork = new Map<string, readonly PushCandidateEvent[]>();
  const sharedOpenings = openingsReader?.for(
    pending.map((item) => item.workId),
  );
  const valid: PushCandidateEvent[] = [];
  const dropKeys: string[] = [];

  for (const item of pending) {
    const matched = revalidatePendingItem(
      env,
      sub,
      viewer,
      item,
      liveByWork,
      nowMs,
      sharedOpenings,
    );
    if (matched) valid.push(matched);
    else dropKeys.push(item.dedupKey);
  }

  if (valid.length === 0) return { live: [], dropKeys };
  const undelivered = new Set(
    store.filterUndelivered(
      sub.subscriptionId,
      valid.map((event) => event.dedupKey),
    ),
  );
  const live: PushCandidateEvent[] = [];
  for (const event of valid) {
    if (undelivered.has(event.dedupKey)) live.push(event);
    else dropKeys.push(event.dedupKey);
  }
  return { live, dropKeys };
}

function authorizeEvent(
  env: InspectionEnv,
  viewer: LiveViewerGrant,
  event: PushCandidateEvent,
  sharedOpenings?: SharedPullOpenings,
): boolean {
  if (event.kind === "reviewer-silent")
    return activeReviewerAlarm(env, viewer, event);
  if (event.kind === "token-renewal") {
    const ownerId = ownerIdOfTokenWork(event.workId);
    return (
      ownerId !== undefined &&
      canSeeTokenAlarm(viewer, event.workId, env.ownerRepos) &&
      isTokenAlarmCurrent(env.store.tokenAlarmState(ownerId), event.dedupKey)
    );
  }
  const currentWork = env.storage.workItem(
    event.workId,
    env.allRepositories,
    event.workId.startsWith("pull:") ? sharedOpenings : undefined,
  );
  const currentRepo = currentWork
    ? env.repoNameOf(currentWork.item)
    : undefined;
  return (
    currentRepo !== undefined &&
    canSeeEvent(env.storage, viewer, {
      repoId: currentRepo,
      ...(event.requiresHostId !== undefined
        ? { requiresHostId: event.requiresHostId }
        : {}),
    })
  );
}

function settleOutcome(input: {
  readonly outcome: PushSendOutcome;
  readonly sub: StoredPushSubscription;
  readonly events: readonly PushCandidateEvent[];
  readonly store: PushStore;
  readonly nowMs: number;
}): void {
  const { outcome, sub, events, store, nowMs } = input;
  const keys = events.map((event) => event.dedupKey);
  switch (outcome.kind) {
    case "delivered":
    case "uncertain":
      // Suppress retries when a dispatched POST timed out and may have arrived.
      store.recordSuccess(sub.subscriptionId, sub.version, keys, nowMs);
      return;
    case "gone":
      // A renewal during the send keeps the ID; only the version sent is gone.
      store.deleteIfVersion(sub.subscriptionId, sub.version);
      return;
    case "aborted":
      return;
    case "held":
    case "rate-limited":
      store.recordRateLimit(sub.subscriptionId, sub.version, outcome.retryAtMs);
      return;
    case "refused":
    case "transient": {
      const retryAtMs =
        outcome.kind === "transient" && outcome.retryAtMs !== null
          ? outcome.retryAtMs
          : nowMs + DEFAULT_TRANSIENT_RETRY_MS;
      store.recordFailure(sub.subscriptionId, sub.version, retryAtMs);
    }
  }
}

function buildEncryptedPush(input: {
  readonly instanceId: string;
  readonly dashboardOrigin: string;
  readonly vapid: VapidKeyPair;
  readonly store: PushStore;
  readonly sub: StoredPushSubscription;
  readonly viewer: LiveViewerGrant;
  readonly events: readonly PushCandidateEvent[];
  readonly nowMs: number;
}):
  | {
      readonly body: Buffer;
      readonly authorization: string;
      readonly topic: string;
    }
  | undefined {
  const {
    instanceId,
    dashboardOrigin,
    vapid,
    store,
    sub,
    viewer,
    events,
    nowMs,
  } = input;
  const keys = validatePushKeys({ p256dh: sub.p256dh, auth: sub.authSecret });
  const endpointUrl = URL.canParse(sub.endpoint)
    ? new URL(sub.endpoint)
    : undefined;
  if (!keys || !endpointUrl) return undefined;
  const readyCount = store.countReadyPulls(
    repositoriesWith(viewer, "work.read"),
    nowMs,
  );
  const payload = buildPushPayload(instanceId, events, readyCount);
  if (!payload) return undefined;
  return {
    body: encryptWebPush(
      new TextEncoder().encode(JSON.stringify(payload)),
      keys,
    ),
    authorization: signVapidAuthorization(
      vapid,
      endpointUrl.origin,
      dashboardOrigin,
      nowMs,
    ),
    topic: payload.tag,
  };
}

function visibleEventsForViewer(
  storage: PushDeliveryStorage,
  viewer: LiveViewerGrant,
  byRepo: ReadonlyMap<string, readonly PushCandidateEvent[]>,
): PushCandidateEvent[] {
  const result: PushCandidateEvent[] = [];
  for (const repoId of repositoriesWith(viewer, "work.read")) {
    const repoEvents = byRepo.get(repoId);
    if (!repoEvents) continue;
    for (const event of repoEvents) {
      if (canSeeEvent(storage, viewer, event)) result.push(event);
    }
  }
  return result;
}

function pendingRowsForViewer(
  viewerSubs: readonly StoredPushSubscription[],
  events: readonly PushCandidateEvent[],
  nowMs: number,
): StoredPendingPush[] {
  const rows: StoredPendingPush[] = [];
  for (const sub of viewerSubs) {
    for (const event of events) {
      if (
        event.serial <= sub.subscribedSerial ||
        !sub.eventKinds.includes(event.kind)
      )
        continue;
      rows.push({
        subscriptionId: sub.subscriptionId,
        dedupKey: event.dedupKey,
        workId: event.workId,
        repoId: event.repoId,
        kind: event.kind,
        path: event.path,
        serial: event.serial,
        ...(event.requiresHostId !== undefined
          ? { requiresHostId: event.requiresHostId }
          : {}),
        enqueuedAtMs: nowMs,
      });
    }
  }
  return rows;
}

/** The transition keys of the events one work item shows at `nowMs`. */
function pushTransitionKeys(scope: PushWorkScope): PushTransitionKeys {
  return (reads, workId, nowMs) =>
    inspectPushWork(reads, scope, workId, 0, nowMs)?.events.map(
      ({ dedupKey }) => dedupKey,
    ) ?? [];
}

export function pushTransitionKeysFor(
  repositories: readonly BoundRepository[],
): PushTransitionKeys {
  return pushTransitionKeys(pushWorkScope(repositories));
}

/** Starts the non-blocking Web Push delivery loop. Callers never await push
 * sends on the request/decision path. */
export function startPushDelivery(
  options: PushDeliveryOptions,
): PushDeliveryHandle {
  const {
    instanceId,
    dashboardOrigin,
    vapid,
    storage,
    store,
    transport,
    repositories,
    clock,
    frontTermMs,
  } = options;
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const grantOf = grantReader(storage, {
    groups: options.groups,
    now: clock.wallMs,
  });
  const env: InspectionEnv = {
    storage,
    grantOf,
    store,
    ...pushWorkScope(repositories),
    repoNames: new Map(
      repositories.map(({ repositoryId, repoId }) => [repositoryId, repoId]),
    ),
    ownerRepos: ownerReposMap(options.sources),
  };

  storage.keepPushTransitions(pushTransitionKeys(env));
  // Every later decision keeps the transition keys it left active.
  const keysKeptAfter = storage.feedPosition(clock.wallMs()).serial;
  const seedBoundary = createPushSeed(env);
  const stopping = new AbortController();
  const inFlight = new InFlightTracker();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let dirty = false;
  let lastSweepAtMs = clock.wallMs();
  let pendingScan: DeltaScan | undefined;

  let refreshReady = true;

  async function buildPendingEntries(
    subs: readonly StoredPushSubscription[],
    events: readonly PushCandidateEvent[],
    nowMs: number,
  ): Promise<StoredPendingPush[] | undefined> {
    if (events.length === 0 || subs.length === 0) return [];
    const byRepo = groupByKey(events, (event) => event.repoId);
    // Two sessions of one person can have the parts of different groups.
    const byViewer = groupByKey(subs, ({ viewer, sessionHash }) =>
      JSON.stringify([viewer, sessionHash]),
    );
    const entries: StoredPendingPush[] = [];
    let processed = 0;
    for (const viewerSubs of byViewer.values()) {
      processed += 1;
      if (processed % YIELD_EVERY_ITEMS === 0) await yieldTurn();
      // A partial batch must not advance the cursor past the viewers it skipped.
      if (stopping.signal.aborted) return undefined;
      const [first] = viewerSubs;
      const viewer = first && pushViewerOf(grantOf, first, nowMs);
      if (!viewer) continue;
      const viewerEvents = visibleEventsForViewer(storage, viewer, byRepo);
      if (viewerEvents.length === 0) continue;
      entries.push(...pendingRowsForViewer(viewerSubs, viewerEvents, nowMs));
    }
    return entries;
  }

  async function seed(): Promise<void> {
    pendingScan = undefined;
    const atMs = await seedBoundary(stopping.signal);
    if (atMs === undefined) return;
    lastSweepAtMs = atMs;
    refreshReady = false;
    dirty = true;
  }

  /** Without a device nothing can be sent. The keys that each decision kept
   * are then enough to know later what is old, so the changed work itself is
   * not read. */
  const isUnwatched = (lastSerial: number): boolean =>
    lastSerial >= keysKeptAfter && store.listSubscriptions().length === 0;

  function inspectScan(
    scan: DeltaScan,
    unwatched: boolean,
    nowMs: number,
    openings: OpeningsReader,
  ): readonly PushCandidateEvent[] {
    if (!unwatched) return inspectDeltaWork(env, scan.work, nowMs, openings);
    // The badge is rebuilt when a device subscribes.
    refreshReady = true;
    return inspectDeltaWork(env, lapsedWork(scan), nowMs, openings);
  }

  /** The keys of the changed work that an unwatched pass did not read. */
  async function keepUnwatched(
    unwatched: boolean,
    lastSerial: number,
    nowMs: number,
  ): Promise<void> {
    if (unwatched)
      await keepTransitionsAfter(env, lastSerial, nowMs, stopping.signal);
  }

  async function ingestDeltaChanges(
    lastSerial: number,
    nowMs: number,
    openings: OpeningsReader,
  ): Promise<boolean> {
    const currentSerial = storage.feedPosition(nowMs).serial;
    const unwatched = isUnwatched(lastSerial);
    if (
      !unwatched &&
      refreshReady &&
      currentSerial - lastSerial <= FEED_DECISIONS
    ) {
      // Rebuild only the badge while the durable cursor can still be replayed.
      await refreshReadyPulls(env, nowMs, stopping.signal);
      refreshReady = false;
      dirty = true;
      return false;
    }
    if (!pendingScan && currentSerial <= lastSerial && nowMs <= lastSweepAtMs)
      return true;

    const scan = pendingScan ?? newScan(lastSerial);
    pendingScan = scan;
    let feedSerial = currentSerial;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // A scan spanning passes still owes the feed from its durable cursor.
      const scanned =
        feedSerial - lastSerial <= FEED_DECISIONS
          ? scanChangedWork(storage, scan, lastSweepAtMs, nowMs)
          : "gap";
      if (scanned === "gap") {
        await seed();
        return false;
      }

      lastSweepAtMs = nowMs;
      if (scanned === "truncated") break;
      const rawEvents = inspectScan(scan, unwatched, nowMs, openings);
      feedSerial = storage.feedPosition(nowMs).serial;
      if (feedSerial <= scan.cursor) {
        await keepUnwatched(unwatched, lastSerial, nowMs);
        await commitDeltaChanges(rawEvents, lastSerial, scan.cursor, nowMs);
        pendingScan = undefined;
        return !stopping.signal.aborted;
      }
      openings.reset();
    }

    // Keep the scan in memory until the live reads are covered by its cursor.
    // The durable cursor stays put so a restart can read these deltas again.
    dirty = true;
    await yieldTurn();
    return true;
  }

  async function commitDeltaChanges(
    rawEvents: readonly PushCandidateEvent[],
    lastSerial: number,
    cursor: number,
    nowMs: number,
  ): Promise<void> {
    // The delta names the last change of the work. The key may be older.
    const shownSince = storage.pushTransitionsSince(
      lastSerial,
      rawEvents.map(({ dedupKey }) => dedupKey),
    );
    const firstSerials = store.recordTransitionSerials(
      rawEvents.map(({ dedupKey, serial }) => ({
        dedupKey,
        serial: shownSince.get(dedupKey) ?? serial,
      })),
      nowMs,
    );
    const stamped = rawEvents.map((event) => ({
      ...event,
      serial: firstSerials.get(event.dedupKey) ?? event.serial,
    }));
    // Re-read subscriptions so a device that subscribed while the batch was read
    // is filtered by its own serial rather than dropped by the older snapshot.
    const currentSubs = store.listSubscriptions();
    const pendingEntries = await buildPendingEntries(
      currentSubs,
      stamped,
      nowMs,
    );
    if (pendingEntries === undefined || stopping.signal.aborted) return;
    store.commitPendingAndCursor(cursor, pendingEntries, nowMs);
  }

  async function sendBatch(
    sub: StoredPushSubscription,
    viewer: LiveViewerGrant,
    batch: readonly PushCandidateEvent[],
    openings: OpeningsReader,
  ): Promise<boolean> {
    const built = buildEncryptedPush({
      instanceId,
      dashboardOrigin,
      vapid,
      store,
      sub,
      viewer,
      events: batch,
      nowMs: clock.wallMs(),
    });
    if (!built) {
      store.deleteById(sub.subscriptionId);
      return false;
    }

    const tracked = inFlight.track(sub.viewer, sub.subscriptionId);
    try {
      const outcome = await transport.send({
        endpoint: sub.endpoint,
        body: built.body,
        authorization: built.authorization,
        topic: built.topic,
        signal: tracked.signal,
        stopBeforeWrite: stopping.signal,
        authorizeBeforeWrite: async () => {
          if (tracked.signal.aborted || !(await storage.ready())) return false;
          const freshSub = store.findById(sub.subscriptionId);
          if (!freshSub || freshSub.version !== sub.version) return false;
          const freshCheck = checkViewerEligibility(
            env,
            freshSub,
            frontTermMs,
            clock.wallMs(),
          );
          if (freshCheck.kind !== "ok") return false;
          const sharedOpenings = openings.for(
            batch.map((event) => event.workId),
          );
          return batch.every((event) =>
            authorizeEvent(
              env,
              freshCheck.viewer,
              event,
              sharedOpenings.get(event.workId),
            ),
          );
        },
      });
      settleOutcome({
        outcome,
        sub,
        events: batch,
        store,
        nowMs: clock.wallMs(),
      });
      if (stopping.signal.aborted) return false;
      return outcome.kind === "delivered" || outcome.kind === "uncertain";
    } finally {
      tracked.release();
    }
  }

  async function deliverOne(
    subId: string,
    openings: OpeningsReader,
  ): Promise<void> {
    if (stopping.signal.aborted || !(await storage.ready())) return;
    const sub = store.findById(subId);
    if (!sub) return;

    const nowMs = clock.wallMs();
    const eligibility = checkViewerEligibility(
      env,
      sub,
      frontTermMs,
      nowMs,
    );
    if (eligibility.kind === "invalid") {
      store.deleteById(sub.subscriptionId);
      return;
    }
    if (eligibility.kind === "defer") return;
    if (sub.nextRetryAtMs !== null && sub.nextRetryAtMs > nowMs) return;

    const pending = store.listPendingForSubscription(sub.subscriptionId, nowMs);
    if (pending.length === 0) return;

    const { live: finalEvents, dropKeys } = revalidatePending(
      env,
      sub,
      eligibility.viewer,
      pending,
      nowMs,
      openings,
    );
    if (dropKeys.length > 0)
      store.deletePendingKeys(sub.subscriptionId, dropKeys);
    if (finalEvents.length === 0) return;

    for (const batch of notificationBatches(finalEvents)) {
      if (batch.length === 0) continue;
      if (!(await sendBatch(sub, eligibility.viewer, batch, openings))) return;
    }
  }

  async function collectDueSubscriptions(
    subs: readonly StoredPushSubscription[],
    nowMs: number,
  ): Promise<string[]> {
    const dueIds: string[] = [];
    let checked = 0;
    for (const { subscriptionId } of subs) {
      checked += 1;
      if (checked % YIELD_EVERY_ITEMS === 0) await yieldTurn();
      if (stopping.signal.aborted) return [];
      // Read again: the person may have renewed the device since the list.
      const sub = store.findById(subscriptionId);
      if (!sub) continue;
      const eligibility = checkViewerEligibility(
        env,
        sub,
        frontTermMs,
        nowMs,
      );
      if (eligibility.kind === "invalid") {
        store.deleteById(sub.subscriptionId);
        continue;
      }
      const waitingRetry =
        sub.nextRetryAtMs !== null && sub.nextRetryAtMs > nowMs;
      if (eligibility.kind === "defer" || waitingRetry) continue;
      if (
        store.listPendingForSubscription(sub.subscriptionId, nowMs).length > 0
      ) {
        dueIds.push(sub.subscriptionId);
      }
    }
    return dueIds;
  }

  async function drain(): Promise<void> {
    if (stopping.signal.aborted) return;
    try {
      const lastSerial = store.lastSerial();
      if (lastSerial === undefined || store.seed.boundary()) {
        await seed();
        return;
      }
      const durable = storage.pushSeedBoundary();
      if (durable) {
        if (durable.at.serial > lastSerial) {
          await seed();
          return;
        }
        await storage.clearPushSeedBoundary();
      }
      if (!(await storage.ready()) || stopping.signal.aborted) return;
      const nowMs = clock.wallMs();
      const openings = openingsReader(storage);
      if (
        !(await measureLoopWork(() =>
          ingestDeltaChanges(lastSerial, nowMs, openings),
        ))
      )
        return;
      const subs = measureLoopWork(() => {
        const found = store.listSubscriptions();
        countLoopRead(found.length);
        return found;
      });
      measureLoopWork(() => {
        ingestTokenAlarms({
          sources: options.sources,
          commit: (...args) => store.commitTokenAlarms(...args),
          subs,
          viewerOf: (sub) => pushViewerOf(grantOf, sub, nowMs),
          ownerRepos: env.ownerRepos,
          nowMs,
        });
        ingestReviewerAlarms(
          env,
          subs,
          (sub) => pushViewerOf(grantOf, sub, nowMs),
          nowMs,
        );
        store.pruneExpired(nowMs);
      });
      const dueIds = await collectDueSubscriptions(subs, nowMs);
      await runBounded(
        dueIds,
        MAX_CONCURRENCY,
        (subId) => deliverOne(subId, openings),
        () => options.onDefect?.("push"),
      );
    } catch {
      options.onDefect?.("push");
    }
  }

  async function runLoop(): Promise<void> {
    if (running !== undefined) return running;
    running = (async () => {
      try {
        do {
          dirty = false;
          await observeLoopPass("push", drain);
        } while (dirty && !stopping.signal.aborted);
      } finally {
        running = undefined;
      }
    })();
    return running;
  }

  function schedule(): void {
    if (stopping.signal.aborted) return;
    dirty = true;
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void runLoop();
    }, coalesceMs);
  }

  const unsubscribeDecision = storage.onDecision(() => schedule());
  // Run initial catch-up after startup and periodic maintenance independently
  // of whether pending deliveries exist.
  void runLoop();
  retryTimer = setInterval(() => {
    if (!stopping.signal.aborted) void runLoop();
  }, RETRY_SWEEP_MS);
  retryTimer.unref?.();

  async function stop(budgetMs?: number): Promise<void> {
    if (stopping.signal.aborted) return running;
    stopping.abort();
    unsubscribeDecision();
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (retryTimer !== undefined) {
      clearInterval(retryTimer);
      retryTimer = undefined;
    }
    if (running === undefined || budgetMs === undefined) return running;
    await drainWithin(running, budgetMs, () => inFlight.abortAll());
  }

  return {
    async flush() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      dirty = true;
      await runLoop();
    },
    cancelViewer(viewer: string) {
      inFlight.abortViewer(viewer);
    },
    cancelSubscription(subscriptionId: string) {
      inFlight.abortSub(subscriptionId);
    },
    stop,
    [Symbol.asyncDispose]: stop,
  };
}
