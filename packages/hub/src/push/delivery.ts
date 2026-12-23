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
import { visibleHosts } from "../adapters/viewer/recovered-directory.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { HubClock } from "../core/clock.ts";
import type { SourcesConfig } from "../program/sources-config.ts";
import { FEED_DECISIONS } from "../storage/feed-changes.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { SharedPullOpenings } from "../storage/publication.ts";
import type { StoredViewer } from "../storage/viewers.ts";
import { encryptWebPush, validatePushKeys } from "./crypto.ts";
import {
  type DeltaScan,
  groupByKey,
  drainWithin,
  InFlightTracker,
  type OpeningsReader,
  openingsReader,
  scanChangedWork,
} from "./delivery-state.ts";
import {
  buildPushPayload,
  inspectChangedWork,
  type PushCandidateEvent,
} from "./events.ts";
import {
  type PushStore,
  type StoredPendingPush,
  type StoredPushSubscription,
  subscriptionLapsed,
} from "./store.ts";
import {
  buildTokenAlarmRows,
  canSeeTokenAlarm,
  isTokenAlarmCurrent,
  ownerAlarmStates,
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
  > {}

export interface PushDeliveryOptions {
  readonly instanceId: string;
  readonly dashboardOrigin: string;
  readonly vapid: VapidKeyPair;
  readonly storage: PushDeliveryStorage;
  readonly store: PushStore;
  readonly transport: PushTransport;
  readonly repositories: readonly BoundRepository[];
  readonly sources?: SourcesConfig;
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
  | { readonly kind: "ok"; readonly viewer: StoredViewer }
  | { readonly kind: "defer" }
  | { readonly kind: "invalid" };

function checkViewerEligibility(
  storage: PushDeliveryStorage,
  sub: StoredPushSubscription,
  frontTermMs: number,
  nowMs: number,
): ViewerEligibility {
  if (subscriptionLapsed(sub, frontTermMs, nowMs)) return { kind: "invalid" };
  const viewer = storage.findViewer(sub.viewer);
  if (
    viewer?.status !== "active" ||
    viewer.expiresAtMs <= nowMs ||
    viewer.repositories.length === 0 ||
    !viewer.capabilities.includes("work.read")
  ) {
    return { kind: "invalid" };
  }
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
  viewer: StoredViewer,
  event: Pick<PushCandidateEvent, "repoId" | "requiresHostId">,
): boolean {
  if (!viewer.repositories.includes(event.repoId)) return false;
  if (event.requiresHostId === undefined) return true;
  return visibleHosts(storage, viewer).includes(event.requiresHostId);
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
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

interface InspectionEnv {
  readonly storage: PushDeliveryStorage;
  readonly store: PushStore;
  readonly repoNames: ReadonlyMap<string, string>;
  readonly allRepositoryIds: readonly string[];
  readonly ownerRepos: ReadonlyMap<string, readonly string[]>;
}

function inspectOneWork(
  env: InspectionEnv,
  workId: string,
  serial: number,
  nowMs: number,
  sharedOpenings?: SharedPullOpenings,
): readonly PushCandidateEvent[] {
  const { storage, store, repoNames, allRepositoryIds } = env;
  const work = storage.workItem(
    workId,
    allRepositoryIds,
    workId.startsWith("pull:") ? sharedOpenings : undefined,
  );
  if (!work) {
    if (workId.startsWith("pull:")) store.clearReadyPull(workId);
    return [];
  }
  const repoId = repoNames.get(work.item.repositoryId ?? "");
  if (!repoId) {
    if (workId.startsWith("pull:")) store.clearReadyPull(workId);
    return [];
  }
  const mergeWish = workId.startsWith("pull:")
    ? storage.mergeWishOf(workId)
    : undefined;
  const inspected = inspectChangedWork({
    work,
    repoId,
    serial,
    nowMs,
    escalatedReservations: storage.escalatedEffectsOf(workId),
    ...(mergeWish ? { mergeWish } : {}),
  });
  if (inspected.readyPull) {
    const { expiresAtMs } = inspected.readyPull;
    if (expiresAtMs !== null) store.setReadyPull(workId, repoId, expiresAtMs);
    else store.clearReadyPull(workId);
  }
  return inspected.events;
}

function inspectDeltaWork(
  env: InspectionEnv,
  scan: DeltaScan,
  nowMs: number,
  openings: OpeningsReader,
): readonly PushCandidateEvent[] {
  const sharedOpenings = openings.for(scan.work.keys());
  const events: PushCandidateEvent[] = [];
  for (const [workId, serial] of scan.work) {
    events.push(
      ...inspectOneWork(env, workId, serial, nowMs, sharedOpenings.get(workId)),
    );
  }
  return events;
}

/** One-time startup / delta-gap seeding of ready-PR index and existing
 * transition baselines so pre-existing ready PRs appear in badge counts
 * without firing false notices on later unrelated edits. */
function seedOpenPullBaselines(
  env: InspectionEnv,
  currentSerial: number,
  nowMs: number,
  openingsReader?: OpeningsReader,
): boolean {
  const { storage, store, repoNames, allRepositoryIds } = env;
  const pullIds = storage.openPullIds(allRepositoryIds);
  const openings = openingsReader?.for(pullIds);
  const readyEntries: {
    workId: string;
    repoId: string;
    expiresAtMs: number;
  }[] = [];
  const baselineKeys: { dedupKey: string; serial: number }[] = [];
  for (const workId of pullIds) {
    const work = storage.workItem(
      workId,
      allRepositoryIds,
      openings?.get(workId),
    );
    if (!work) continue;
    const repoId = repoNames.get(work.item.repositoryId ?? "");
    if (!repoId) continue;
    const mergeWish = storage.mergeWishOf(workId);
    const inspected = inspectChangedWork({
      work,
      repoId,
      serial: currentSerial,
      nowMs,
      escalatedReservations: storage.escalatedEffectsOf(workId),
      ...(mergeWish ? { mergeWish } : {}),
    });
    if (inspected.readyPull?.expiresAtMs) {
      readyEntries.push({
        workId,
        repoId,
        expiresAtMs: inspected.readyPull.expiresAtMs,
      });
    }
    for (const event of inspected.events) {
      baselineKeys.push({ dedupKey: event.dedupKey, serial: currentSerial });
    }
  }
  if (storage.feedPosition(nowMs).serial > currentSerial) return false;
  store.replaceReadyPulls(readyEntries);
  store.recordTransitionSerials(baselineKeys, nowMs);
  return true;
}

function revalidatePendingItem(
  env: InspectionEnv,
  sub: StoredPushSubscription,
  viewer: StoredViewer,
  item: StoredPendingPush,
  liveByWork: Map<string, readonly PushCandidateEvent[]>,
  nowMs: number,
  sharedOpenings?: ReadonlyMap<string, SharedPullOpenings>,
): PushCandidateEvent | undefined {
  if (!sub.eventKinds.includes(item.kind)) return undefined;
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
  viewer: StoredViewer,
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
  viewer: StoredViewer,
  event: PushCandidateEvent,
  sharedOpenings?: SharedPullOpenings,
): boolean {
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
    env.allRepositoryIds,
    event.workId.startsWith("pull:") ? sharedOpenings : undefined,
  );
  const currentRepo = currentWork
    ? env.repoNames.get(currentWork.item.repositoryId ?? "")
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
  readonly viewer: StoredViewer;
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
  const readyCount = store.countReadyPulls(viewer.repositories, nowMs);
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
  viewer: StoredViewer,
  byRepo: ReadonlyMap<string, readonly PushCandidateEvent[]>,
): PushCandidateEvent[] {
  const result: PushCandidateEvent[] = [];
  for (const repoId of viewer.repositories) {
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

function activePushViewer(
  storage: PushDeliveryStorage,
  viewerId: string,
  nowMs: number,
): StoredViewer | undefined {
  const viewer = storage.findViewer(viewerId);
  const valid =
    viewer?.status === "active" &&
    viewer.expiresAtMs > nowMs &&
    viewer.repositories.length > 0 &&
    viewer.capabilities.includes("work.read");
  return valid ? viewer : undefined;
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
  const env: InspectionEnv = {
    storage,
    store,
    repoNames: new Map(
      repositories.map(({ repositoryId, repoId }) => [repositoryId, repoId]),
    ),
    allRepositoryIds: repositories.map(({ repositoryId }) => repositoryId),
    ownerRepos: ownerReposMap(options.sources),
  };

  const stopping = new AbortController();
  const inFlight = new InFlightTracker();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let dirty = false;
  let lastSweepAtMs = clock.wallMs();
  let pendingScan: DeltaScan | undefined;

  // Initialize watermark and seed ready-PR baselines once on startup so
  // pre-existing backlog sends NOTHING while ready counts start accurate.
  const initPos = storage.feedPosition(lastSweepAtMs);
  store.getOrInitSerial(initPos.serial, lastSweepAtMs);
  let needsBaselines = !seedOpenPullBaselines(
    env,
    initPos.serial,
    lastSweepAtMs,
    openingsReader(storage),
  );

  async function buildPendingEntries(
    subs: readonly StoredPushSubscription[],
    events: readonly PushCandidateEvent[],
    nowMs: number,
  ): Promise<StoredPendingPush[] | undefined> {
    if (events.length === 0 || subs.length === 0) return [];
    const byRepo = groupByKey(events, (event) => event.repoId);
    const byViewer = groupByKey(subs, (sub) => sub.viewer);
    const entries: StoredPendingPush[] = [];
    let processed = 0;
    for (const [viewerId, viewerSubs] of byViewer) {
      processed += 1;
      if (processed % YIELD_EVERY_ITEMS === 0) await yieldTurn();
      // A partial batch must not advance the cursor past the viewers it skipped.
      if (stopping.signal.aborted) return undefined;
      const viewer = activePushViewer(storage, viewerId, nowMs);
      if (!viewer) continue;
      const viewerEvents = visibleEventsForViewer(storage, viewer, byRepo);
      if (viewerEvents.length === 0) continue;
      entries.push(...pendingRowsForViewer(viewerSubs, viewerEvents, nowMs));
    }
    return entries;
  }

  async function ingestDeltaChanges(
    nowMs: number,
    openings: OpeningsReader,
  ): Promise<void> {
    const currentSerial = storage.feedPosition(nowMs).serial;
    const { lastSerial } = store.getOrInitSerial(currentSerial, nowMs);
    if (
      !needsBaselines &&
      !pendingScan &&
      currentSerial <= lastSerial &&
      nowMs <= lastSweepAtMs
    )
      return;

    const scan = pendingScan ?? { cursor: lastSerial, work: new Map() };
    pendingScan = scan;
    let feedSerial = currentSerial;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // A scan spanning passes still owes the feed from its durable cursor.
      const scanned =
        !needsBaselines && feedSerial - lastSerial <= FEED_DECISIONS
          ? scanChangedWork(storage, scan, lastSweepAtMs, nowMs)
          : "gap";
      if (scanned === "gap") {
        await recoverDeltaGap(feedSerial, nowMs, openings);
        return;
      }

      lastSweepAtMs = nowMs;
      if (scanned === "truncated") break;
      const rawEvents = inspectDeltaWork(env, scan, nowMs, openings);
      feedSerial = storage.feedPosition(nowMs).serial;
      if (feedSerial <= scan.cursor) {
        await commitDeltaChanges(rawEvents, scan.cursor, nowMs);
        pendingScan = undefined;
        return;
      }
      openings.reset();
    }

    // Keep the scan in memory until the live reads are covered by its cursor.
    // The durable cursor stays put so a restart can read these deltas again.
    dirty = true;
    await yieldTurn();
  }

  async function recoverDeltaGap(
    serial: number,
    nowMs: number,
    openings: OpeningsReader,
  ): Promise<void> {
    if (!seedOpenPullBaselines(env, serial, nowMs, openings)) {
      openings.reset();
      dirty = true;
      await yieldTurn();
      return;
    }
    store.setLastSerial(serial);
    lastSweepAtMs = nowMs;
    pendingScan = undefined;
    needsBaselines = false;
  }

  async function commitDeltaChanges(
    rawEvents: readonly PushCandidateEvent[],
    cursor: number,
    nowMs: number,
  ): Promise<void> {
    const firstSerials = store.recordTransitionSerials(
      rawEvents.map(({ dedupKey, serial }) => ({ dedupKey, serial })),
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
    if (pendingEntries === undefined) return;
    store.commitPendingAndCursor(cursor, pendingEntries, nowMs);
  }

  async function sendBatch(
    sub: StoredPushSubscription,
    viewer: StoredViewer,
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
            storage,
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
      storage,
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

    // Never collapse token-renewal health alerts into mixed work bursts.
    const tokenEvents = finalEvents.filter((e) => e.kind === "token-renewal");
    const workEvents = finalEvents.filter((e) => e.kind !== "token-renewal");
    for (const batch of [tokenEvents, workEvents]) {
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
        storage,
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

  function ingestTokenAlarms(
    subs: readonly StoredPushSubscription[],
    nowMs: number,
  ): void {
    if (!options.sources) return;
    const states = ownerAlarmStates(options.sources, nowMs);
    if (states.length === 0) return;
    store.commitTokenAlarms(
      states,
      (transitions) =>
        buildTokenAlarmRows({
          transitions,
          subs,
          viewerOf: (viewerId) => activePushViewer(storage, viewerId, nowMs),
          ownerRepos: env.ownerRepos,
          nowMs,
        }),
      nowMs,
    );
  }

  async function drain(): Promise<void> {
    if (stopping.signal.aborted || !(await storage.ready())) return;
    try {
      const nowMs = clock.wallMs();
      const openings = openingsReader(storage);
      await measureLoopWork(() => ingestDeltaChanges(nowMs, openings));
      const subs = measureLoopWork(() => {
        const found = store.listSubscriptions();
        countLoopRead(found.length);
        return found;
      });
      measureLoopWork(() => {
        ingestTokenAlarms(subs, nowMs);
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
  schedule();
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
