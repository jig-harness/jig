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
} from "../adapters/viewer/recovered-directory.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { HubClock } from "../core/clock.ts";
import { repositoriesWith } from "../core/viewer/access.ts";
import type { GroupAccess } from "../core/viewer/group-access.ts";
import type { LiveViewerGrant } from "../core/viewer/ports.ts";
import type { SourceRefusals } from "../program/credential-refusals.ts";
import type { SourcesConfig } from "../program/sources-config.ts";
import { FEED_DECISIONS } from "../storage/feed-changes.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { PastNoticeReads } from "../storage/notice-reads.ts";
import type { SharedPullOpenings } from "../storage/publication.ts";
import type { PushTransitionKeys } from "../storage/push-seed.ts";
import { encryptWebPush, validatePushKeys } from "./crypto.ts";
import {
  ActiveSends,
  type DeltaScan,
  DeliveryAbandoned,
  gatedStores,
  groupByKey,
  drainWithin,
  InFlightTracker,
  keepTransitionsAfter,
  yieldTurn,
  lapsedWork,
  type OpeningsReader,
  newScan,
  openingsReader,
  pendingRowsForViewer,
  runBounded,
  visibleEventsForViewer,
  scanChangedWork,
  settleOutcome,
} from "./delivery-state.ts";
import { buildPushPayload, type PushCandidateEvent } from "./events.ts";
import {
  canSeeEvent,
  checkViewerEligibility,
  deviceViewerOf,
  pushViewerOf,
} from "./recipients.ts";
import {
  createPushSeed,
  eventsNow,
  inspectOneWork,
  inspectPushWork,
  pushWorkScope,
  type PushWorkScope,
  refreshReadyPulls,
} from "./seed.ts";
import type {
  PushStore,
  StoredPendingPush,
  StoredPushSubscription,
} from "./store.ts";
import {
  ingestTokenAlarms,
  canSeeTokenAlarm,
  isTokenAlarmCurrent,
  ownerIdOfTokenWork,
  ownerReposMap,
} from "./token-alarms.ts";
import {
  type InTopics,
  inTopics,
  needsTopics,
  readTopics,
  stillNews,
  TopicLooks,
  topicNews,
  untoldNews,
} from "./topic-notices.ts";
import type { PushTransport } from "./transport.ts";
import { signVapidAuthorization, type VapidKeyPair } from "./vapid.ts";

const DEFAULT_COALESCE_MS = 150;
const RETRY_SWEEP_MS = 30_000;
const MAX_CONCURRENCY = 4;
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
      | "noticeReads"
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
      | "findTopicPerson"
      | "belongsToTopic"
      | "questionsToTell"
      | "reportsToTell"
      | "tasksToTell"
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
  /** The credentials a source refuses now. */
  readonly refusals?: SourceRefusals | undefined;
  /** What the running mapping gives the provider's groups. */
  readonly groups?: GroupAccess | undefined;
  readonly clock: HubClock;
  readonly coalesceMs?: number;
  /** How long a device subscribed through a trusted front may stay unseen. */
  readonly frontTermMs: number;
  /** Until when a person put questions from topics aside. */
  readonly putAside: InspectionEnv["putAside"];
  readonly onDefect?: (phase: string) => void;
}

export interface PushDeliveryHandle extends AsyncDisposable {
  /** Triggers an immediate coalesced drain (used in tests and on wake). */
  flush(): Promise<void>;
  /** Aborts any in-flight unsent sends for `viewer` immediately. */
  cancelViewer(viewer: string): void;
  /** Ends the devices of somebody whose grant names no repository any more,
   * unless they belong to a topic. */
  endWithoutTopic(viewer: string): Promise<void>;
  /** Aborts any in-flight unsent sends for one `subscriptionId` immediately. */
  cancelSubscription(subscriptionId: string): void;
  /** Stops new sends and waits up to `budgetMs` for the worker to settle;
   * once the budget passes, aborts in-flight sends and returns, and late work
   * no longer touches either store. Without `budgetMs`, waits for the worker
   * to settle. */
  stop(budgetMs?: number): Promise<void>;
}

interface InspectionEnv extends PushWorkScope {
  readonly storage: PushDeliveryStorage;
  readonly grantOf: GrantReader;
  readonly store: PushStore;
  readonly putAside: (
    person: string,
    nowMs: number,
  ) => ReadonlyMap<string, number> | undefined;
  /** Names of the Hub's own repositories by stable ID, for alarms about a
   * repository rather than a work item. */
  readonly repoNames: ReadonlyMap<string, string>;
  readonly ownerRepos: ReadonlyMap<string, readonly string[]>;
}

function inspectDeltaWork(
  env: InspectionEnv,
  work: ReadonlyMap<string, number>,
  nowMs: number,
  openings: OpeningsReader,
): readonly PushCandidateEvent[] {
  const sharedOpenings = openings.for(work.keys());
  const events: PushCandidateEvent[] = [];
  using past = env.storage.noticeReads(nowMs);
  for (const [workId, serial] of work) {
    events.push(
      ...(inspectOneWork(
        env,
        past,
        workId,
        serial,
        nowMs,
        sharedOpenings.get(workId),
      ) ?? []),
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
  past: PastNoticeReads,
  sharedOpenings: ReadonlyMap<string, SharedPullOpenings>,
): PushCandidateEvent | "unreadable" | undefined {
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
  const currentEvents = eventsNow(
    env,
    past,
    liveByWork,
    item,
    nowMs,
    sharedOpenings.get(item.workId),
  );
  if (!currentEvents) return "unreadable";
  const matched = currentEvents.find(
    (candidate) => candidate.dedupKey === item.dedupKey,
  );
  return matched && canSeeEvent(env.storage, viewer, matched)
    ? matched
    : undefined;
}

/** Re-verifies every pending candidate against CURRENT Hub work ownership and
 * live state, dropping stale, moved, deleted, or already-delivered candidates.
 * One whose work can't be read is neither sent nor dropped: it waits for the
 * record to be whole, at most as long as any pending notice. */
function revalidatePending(
  env: InspectionEnv,
  sub: StoredPushSubscription,
  viewer: LiveViewerGrant,
  pending: readonly StoredPendingPush[],
  nowMs: number,
  openings: OpeningsReader,
): {
  readonly live: readonly PushCandidateEvent[];
  readonly dropKeys: readonly string[];
} {
  const { store } = env;
  const liveByWork = new Map<string, readonly PushCandidateEvent[]>();
  const sharedOpenings = openings.for(pending.map((item) => item.workId));
  using past = env.storage.noticeReads(nowMs);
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
      past,
      sharedOpenings,
    );
    if (matched === "unreadable") continue;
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
  past: PastNoticeReads,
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
  const currentWork = past.read(event.workId, env.storage, ({ workItem }) =>
    workItem(
      event.workId,
      env.allRepositories,
      event.workId.startsWith("pull:") ? sharedOpenings : undefined,
    ),
  );
  const currentRepo =
    currentWork && currentWork !== "unreadable"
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
    storage: rawStorage,
    store: rawStore,
    transport,
    repositories,
    clock,
    frontTermMs,
  } = options;
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  let abandoned = false;
  const storage = gatedStores(rawStorage, () => abandoned);
  const store = gatedStores(rawStore, () => abandoned);
  const grantOf = grantReader(storage, {
    groups: options.groups,
    now: clock.wallMs,
  });
  const env: InspectionEnv = {
    storage,
    grantOf,
    store,
    putAside: options.putAside,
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
  const activeSends = new ActiveSends();
  const halted = () => stopping.signal.aborted || abandoned;
  /** Whether the worker may use the stores around one readiness check: not
   * stopped or abandoned before or after the check, and not cancelled. */
  const readyFor = async (signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted || halted()) return false;
    if (!(await storage.ready())) return false;
    return !signal?.aborted && !halted();
  };
  const reportPushDefect = (error: unknown) => {
    if (!(error instanceof DeliveryAbandoned)) options.onDefect?.("push");
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let dirty = false;
  let lastSweepAtMs = clock.wallMs();
  let pendingScan: DeltaScan | undefined;

  const topics = new TopicLooks(() => abandoned);
  const gaveUp = Promise.withResolvers<void>();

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
    return !stopping.signal.aborted;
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

  /** The number in topics of the person behind this device, where it matters. */
  async function personBehind(sub: StoredPushSubscription): Promise<InTopics> {
    const grant = deviceViewerOf(grantOf, sub, clock.wallMs());
    return needsTopics(sub, grant)
      ? await topics.person(() => inTopics(storage, sub.viewer))
      : undefined;
  }

  async function sendBatch(
    sub: StoredPushSubscription,
    viewer: LiveViewerGrant,
    batch: readonly PushCandidateEvent[],
    openings: OpeningsReader,
  ): Promise<boolean> {
    if (halted()) return false;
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
    const sending = activeSends.add(sub, batch);
    try {
      const outcome = await transport.send({
        endpoint: sub.endpoint,
        body: built.body,
        authorization: built.authorization,
        topic: built.topic,
        signal: tracked.signal,
        stopBeforeWrite: stopping.signal,
        onDispatch: () => {
          sending.dispatched = true;
        },
        authorizeBeforeWrite: async () =>
          (await topics.at(sub, async () => {
            const person = await personBehind(sub);
            if (!(await readyFor(tracked.signal))) return false;
            // From here until the transport starts the request nothing waits.
            const freshSub = store.findById(sub.subscriptionId);
            if (!freshSub || freshSub.version !== sub.version) return false;
            const freshCheck = checkViewerEligibility(
              env,
              freshSub,
              frontTermMs,
              clock.wallMs(),
              person,
            );
            if (freshCheck.kind !== "ok") return false;
            if (batch.some(({ questions }) => questions))
              return stillNews(
                batch,
                readTopics(() =>
                  topicNews(env, freshSub, person, clock.wallMs()),
                ),
              );
            const sharedOpenings = openings.for(
              batch.map((event) => event.workId),
            );
            using past = storage.noticeReads(clock.wallMs());
            return batch.every((event) =>
              authorizeEvent(
                env,
                freshCheck.viewer,
                event,
                past,
                sharedOpenings.get(event.workId),
              ),
            );
          })) ?? false,
      });
      if (!sending.settled && !abandoned) {
        sending.settled = true;
        settleOutcome({
          outcome,
          sub,
          events: batch,
          store,
          nowMs: clock.wallMs(),
        });
      }
      if (stopping.signal.aborted) return false;
      return outcome.kind === "delivered" || outcome.kind === "uncertain";
    } finally {
      activeSends.delete(sending);
      tracked.release();
    }
  }

  const personOf = async (subId: string): Promise<InTopics> => {
    const listed = store.findById(subId);
    return listed && (await personBehind(listed));
  };

  /** The device as it is now, if something may go to it. One whose person has no
   * access any more is removed. */
  function dueDevice(subId: string, person: InTopics, nowMs: number) {
    const sub = store.findById(subId);
    if (!sub) return undefined;
    const eligibility = checkViewerEligibility(
      env,
      sub,
      frontTermMs,
      nowMs,
      person,
    );
    if (eligibility.kind === "invalid") store.deleteById(sub.subscriptionId);
    const waitsForRetry =
      sub.nextRetryAtMs !== null && sub.nextRetryAtMs > nowMs;
    if (eligibility.kind !== "ok" || waitsForRetry) return undefined;
    return { sub, viewer: eligibility.viewer };
  }

  async function deliverOne(
    subId: string,
    openings: OpeningsReader,
  ): Promise<void> {
    const person = await personOf(subId);
    if (!(await readyFor())) return;
    const nowMs = clock.wallMs();
    const due = dueDevice(subId, person, nowMs);
    if (!due) return;
    const { sub, viewer } = due;

    const pending = store.listPendingForSubscription(sub.subscriptionId, nowMs);
    const news = untoldNews(env, sub, person, nowMs);
    if (pending.length + news.length === 0) return;

    const { live: finalEvents, dropKeys } = revalidatePending(
      env,
      sub,
      viewer,
      pending,
      nowMs,
      openings,
    );
    if (dropKeys.length > 0)
      store.deletePendingKeys(sub.subscriptionId, dropKeys);
    for (const batch of notificationBatches([...news, ...finalEvents])) {
      if (batch.length === 0) continue;
      if (!(await sendBatch(sub, viewer, batch, openings))) return;
    }
  }

  async function isDue(subId: string, nowMs: number): Promise<boolean> {
    // Read again: the person may have renewed the device since the list.
    const person = await personOf(subId);
    if (stopping.signal.aborted) return false;
    const due = dueDevice(subId, person, nowMs);
    return (
      due !== undefined &&
      (store.listPendingForSubscription(subId, nowMs).length > 0 ||
        untoldNews(env, due.sub, person, nowMs).length > 0)
    );
  }

  async function collectDueSubscriptions(
    subs: readonly StoredPushSubscription[],
    nowMs: number,
  ): Promise<StoredPushSubscription[]> {
    const dueSubs: StoredPushSubscription[] = [];
    let checked = 0;
    for (const sub of subs) {
      checked += 1;
      if (checked % YIELD_EVERY_ITEMS === 0) await yieldTurn();
      if (stopping.signal.aborted) return [];
      if (await topics.at(sub, () => isDue(sub.subscriptionId, nowMs)))
        dueSubs.push(sub);
    }
    return stopping.signal.aborted ? [] : dueSubs;
  }

  /** What failed for some devices is reported once for the pass. */
  async function deliverTo(
    subs: readonly StoredPushSubscription[],
    openings: OpeningsReader,
  ): Promise<void> {
    let hasFailed = false;
    for (const group of topics.begin(subs))
      await runBounded(
        await collectDueSubscriptions(group, clock.wallMs()),
        MAX_CONCURRENCY,
        (sub) => topics.at(sub, () => deliverOne(sub.subscriptionId, openings)),
        () => {
          hasFailed = true;
        },
      );
    if (hasFailed || topics.hasFailed) options.onDefect?.("push");
  }

  async function drain(): Promise<void> {
    if (halted()) return;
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
        await storage.clearPushSeedBoundary(stopping.signal);
      }
      if (!(await readyFor())) return;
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
          refusals: options.refusals,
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
      await deliverTo(subs, openings);
    } catch (error) {
      reportPushDefect(error);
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

  function beginStop(): void {
    if (stopping.signal.aborted) return;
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
  }

  function abandon(): void {
    const nowMs = clock.wallMs();
    activeSends.settleDispatched((sending) => {
      try {
        settleOutcome({
          // Only the receipt is written; no retry is scheduled.
          outcome: { kind: "uncertain", retryAtMs: nowMs },
          sub: sending.sub,
          events: sending.events,
          store,
          nowMs,
        });
      } catch {
        options.onDefect?.("push");
      }
    });
    abandoned = true;
    inFlight.abortAll();
    gaveUp.resolve();
  }

  // Once a bounded call gives the worker up, a call without a budget ends too.
  async function stop(budgetMs?: number): Promise<void> {
    beginStop();
    if (running === undefined || abandoned) return;
    if (budgetMs === undefined) return Promise.race([running, gaveUp.promise]);
    await drainWithin(running, budgetMs, abandon);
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
    async endWithoutTopic(viewer: string) {
      inFlight.abortViewer(viewer);
      // Unknown is no proof of leaving: the sweep asks again, and sends nothing
      // until it knows.
      if ((await inTopics(storage, viewer)) === null)
        store.deleteViewer(viewer);
    },
    cancelSubscription(subscriptionId: string) {
      inFlight.abortSub(subscriptionId);
    },
    stop,
    [Symbol.asyncDispose]: stop,
  };
}
