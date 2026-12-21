// Scope: non-blocking background Web Push delivery worker.
// Wakes on Hub decisions, reads only incrementally changed work IDs from
// `stream_delta` (never scanning all items), coalesces bursts into a single
// summary notification, re-verifies each viewer's live grant, session,
// repository access and host visibility immediately before encrypting and
// sending, and cleans up revoked or gone (404/410) subscriptions.
import { visibleHosts } from "../adapters/viewer/recovered-directory.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { HubClock } from "../core/clock.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { StoredViewer } from "../storage/viewers.ts";
import { encryptWebPush, validatePushKeys } from "./crypto.ts";
import {
  buildPushPayload,
  inspectChangedWork,
  type PushCandidateEvent,
} from "./events.ts";
import type { PushStore, StoredPushSubscription } from "./store.ts";
import type { PushSendOutcome, PushTransport } from "./transport.ts";
import { signVapidAuthorization, type VapidKeyPair } from "./vapid.ts";

const DEFAULT_COALESCE_MS = 150;
const RETRY_SWEEP_MS = 30_000;
const MAX_CONCURRENCY = 4;
const DELTA_BATCH_LIMIT = 500;
const MAX_DELTA_BATCHES_PER_DRAIN = 20;
const DEFAULT_TRANSIENT_RETRY_MS = 60_000;

export interface PushDeliveryStorage
  extends Pick<
    RecoveredHubStorage,
    | "feedPosition"
    | "changedWorkSince"
    | "workItem"
    | "escalatedEffectsOf"
    | "mergeWishOf"
    | "findViewer"
    | "admitsViewer"
    | "findSession"
    | "enrollments"
    | "onDecision"
    | "serving"
  > {}

export interface PushDeliveryOptions {
  readonly instanceId: string;
  readonly dashboardOrigin: string;
  readonly vapid: VapidKeyPair;
  readonly storage: PushDeliveryStorage;
  readonly store: PushStore;
  readonly transport: PushTransport;
  readonly repositories: readonly BoundRepository[];
  readonly clock: HubClock;
  readonly coalesceMs?: number;
  readonly onDefect?: (phase: string) => void;
}

export interface PushDeliveryHandle extends AsyncDisposable {
  /** Triggers an immediate coalesced drain (used in tests and on wake). */
  flush(): Promise<void>;
  /** Stops the worker and aborts in-flight outbound sends. */
  stop(): Promise<void>;
}

type PendingMap = Map<string, Map<string, PushCandidateEvent>>;

function liveGrantFor(
  storage: PushDeliveryStorage,
  sub: StoredPushSubscription,
  nowMs: number,
): StoredViewer | undefined {
  const viewer = storage.findViewer(sub.viewer);
  if (
    viewer?.status !== "active" ||
    viewer.expiresAtMs <= nowMs ||
    viewer.repositories.length === 0
  )
    return undefined;
  if (!storage.admitsViewer(sub.viewer, viewer.grantRevision)) return undefined;
  if (sub.sessionHash !== null && !storage.findSession(sub.sessionHash))
    return undefined;
  return viewer;
}

function canSeeEvent(
  storage: PushDeliveryStorage,
  viewer: StoredViewer,
  event: PushCandidateEvent,
): boolean {
  if (!viewer.repositories.includes(event.repoId)) return false;
  if (event.requiresHostId === undefined) return true;
  return visibleHosts(storage, viewer).includes(event.requiresHostId);
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (next < items.length) {
        const item = items[next++];
        if (item !== undefined) await worker(item);
      }
    }),
  );
}

function drainChangedWork(
  storage: PushDeliveryStorage,
  startSerial: number,
):
  | {
      readonly work: ReadonlyMap<string, number>;
      readonly cursor: number;
      readonly truncated: boolean;
    }
  | undefined {
  const changedWork = new Map<string, number>();
  let cursor = startSerial;
  let truncated = false;
  for (let i = 0; i < MAX_DELTA_BATCHES_PER_DRAIN; i += 1) {
    const batch = storage.changedWorkSince(cursor, DELTA_BATCH_LIMIT);
    if (!batch) return undefined;
    for (const [workId, serial] of batch.work) changedWork.set(workId, serial);
    cursor = batch.serial;
    truncated = batch.truncated;
    if (!truncated) break;
  }
  return { work: changedWork, cursor, truncated };
}

function inspectOneWork(
  input: {
    readonly storage: PushDeliveryStorage;
    readonly store: PushStore;
    readonly repoNames: ReadonlyMap<string, string>;
    readonly allRepositoryIds: readonly string[];
    readonly nowMs: number;
  },
  workId: string,
  serial: number,
): readonly PushCandidateEvent[] {
  const { storage, store, repoNames, allRepositoryIds, nowMs } = input;
  const work = storage.workItem(workId, allRepositoryIds);
  if (!work) {
    if (workId.startsWith("pull:")) store.clearReadyPull(workId);
    return [];
  }
  const repoId = repoNames.get(work.item.repositoryId ?? "");
  if (!repoId) return [];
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

function inspectChangedBatch(input: {
  readonly storage: PushDeliveryStorage;
  readonly store: PushStore;
  readonly repoNames: ReadonlyMap<string, string>;
  readonly allRepositoryIds: readonly string[];
  readonly changedWork: ReadonlyMap<string, number>;
  readonly nowMs: number;
}): PushCandidateEvent[] {
  const events: PushCandidateEvent[] = [];
  for (const [workId, serial] of input.changedWork) {
    events.push(...inspectOneWork(input, workId, serial));
  }
  return events;
}

function enqueueEvents(
  pendingBySub: PendingMap,
  subs: readonly StoredPushSubscription[],
  events: readonly PushCandidateEvent[],
): void {
  if (events.length === 0 || subs.length === 0) return;
  for (const sub of subs) {
    let bucket = pendingBySub.get(sub.subscriptionId);
    for (const event of events) {
      if (
        event.serial <= sub.subscribedSerial ||
        !sub.eventKinds.includes(event.kind)
      )
        continue;
      if (!bucket) {
        bucket = new Map();
        pendingBySub.set(sub.subscriptionId, bucket);
      }
      bucket.set(event.dedupKey, event);
    }
  }
}

function selectUndelivered(
  storage: PushDeliveryStorage,
  store: PushStore,
  sub: StoredPushSubscription,
  viewer: StoredViewer,
  bucket: Map<string, PushCandidateEvent>,
): readonly PushCandidateEvent[] {
  const eligible: PushCandidateEvent[] = [];
  for (const [dedupKey, event] of bucket) {
    const allowed =
      event.serial > sub.subscribedSerial &&
      sub.eventKinds.includes(event.kind) &&
      canSeeEvent(storage, viewer, event);
    if (allowed) eligible.push(event);
    else bucket.delete(dedupKey);
  }
  if (eligible.length === 0) return [];
  const undelivered = new Set(
    store.filterUndelivered(
      sub.subscriptionId,
      eligible.map((event) => event.dedupKey),
    ),
  );
  const ready: PushCandidateEvent[] = [];
  for (const event of eligible) {
    if (undelivered.has(event.dedupKey)) ready.push(event);
    else bucket.delete(event.dedupKey);
  }
  return ready;
}

function settleOutcome(input: {
  readonly outcome: PushSendOutcome;
  readonly subId: string;
  readonly events: readonly PushCandidateEvent[];
  readonly bucket: Map<string, PushCandidateEvent>;
  readonly pendingBySub: PendingMap;
  readonly store: PushStore;
  readonly nowMs: number;
}): void {
  const { outcome, subId, events, bucket, pendingBySub, store, nowMs } = input;
  switch (outcome.kind) {
    case "delivered": {
      const keys = events.map((event) => event.dedupKey);
      store.recordSuccess(subId, keys, nowMs);
      for (const key of keys) bucket.delete(key);
      if (bucket.size === 0) pendingBySub.delete(subId);
      return;
    }
    case "gone":
      pendingBySub.delete(subId);
      store.deleteById(subId);
      return;
    case "rate-limited":
      store.recordRateLimit(subId, outcome.retryAtMs);
      return;
    case "refused":
    case "transient": {
      const retryAtMs =
        outcome.kind === "transient" && outcome.retryAtMs !== null
          ? outcome.retryAtMs
          : nowMs + DEFAULT_TRANSIENT_RETRY_MS;
      if (store.recordFailure(subId, retryAtMs).deleted)
        pendingBySub.delete(subId);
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
}): { readonly body: Buffer; readonly authorization: string } | undefined {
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
  };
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
  } = options;
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const repoNames = new Map(
    repositories.map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );
  const allRepositoryIds = repositories.map(({ repositoryId }) => repositoryId);

  const stopping = new AbortController();
  const pendingBySub: PendingMap = new Map();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let dirty = false;

  // Initialize watermark on first switch-on so pre-existing backlog sends NOTHING.
  store.getOrInitSerial(
    storage.feedPosition(clock.wallMs()).serial,
    clock.wallMs(),
  );

  function collectNewEvents(): readonly PushCandidateEvent[] {
    if (!storage.serving()) return [];
    const nowMs = clock.wallMs();
    const currentSerial = storage.feedPosition(nowMs).serial;
    const { lastSerial } = store.getOrInitSerial(currentSerial, nowMs);
    if (currentSerial <= lastSerial) return [];
    if (!store.hasSubscriptions()) {
      store.setLastSerial(currentSerial);
      return [];
    }
    const drained = drainChangedWork(storage, lastSerial);
    if (!drained) {
      store.setLastSerial(currentSerial);
      return [];
    }
    const events = inspectChangedBatch({
      storage,
      store,
      repoNames,
      allRepositoryIds,
      changedWork: drained.work,
      nowMs,
    });
    store.setLastSerial(drained.cursor);
    if (drained.truncated) dirty = true;
    return events;
  }

  function dropInvalid(subId: string): void {
    pendingBySub.delete(subId);
    store.deleteById(subId);
  }

  async function deliverOne(sub: StoredPushSubscription): Promise<void> {
    if (stopping.signal.aborted || !storage.serving()) return;
    const nowMs = clock.wallMs();
    const viewer = liveGrantFor(storage, sub, nowMs);
    if (!viewer) return dropInvalid(sub.subscriptionId);

    const bucket = pendingBySub.get(sub.subscriptionId);
    if (!bucket?.size) return;
    if (sub.nextRetryAtMs !== null && sub.nextRetryAtMs > nowMs) return;

    const toSend = selectUndelivered(storage, store, sub, viewer, bucket);
    if (toSend.length === 0) return;

    const verified = liveGrantFor(storage, sub, clock.wallMs());
    if (!verified) return dropInvalid(sub.subscriptionId);
    const finalEvents = toSend.filter((event) =>
      canSeeEvent(storage, verified, event),
    );
    if (finalEvents.length === 0) {
      for (const event of toSend) bucket.delete(event.dedupKey);
      return;
    }

    const built = buildEncryptedPush({
      instanceId,
      dashboardOrigin,
      vapid,
      store,
      sub,
      viewer: verified,
      events: finalEvents,
      nowMs: clock.wallMs(),
    });
    if (!built) return dropInvalid(sub.subscriptionId);

    const outcome = await transport.send({
      endpoint: sub.endpoint,
      body: built.body,
      authorization: built.authorization,
      signal: stopping.signal,
    });
    if (stopping.signal.aborted) return;
    settleOutcome({
      outcome,
      subId: sub.subscriptionId,
      events: finalEvents,
      bucket,
      pendingBySub,
      store,
      nowMs: clock.wallMs(),
    });
  }

  async function drain(): Promise<void> {
    if (stopping.signal.aborted) return;
    try {
      const events = collectNewEvents();
      const subs = store.listSubscriptions();
      enqueueEvents(pendingBySub, subs, events);
      const due = subs.filter((sub) => {
        if ((pendingBySub.get(sub.subscriptionId)?.size ?? 0) > 0) return true;
        if (!liveGrantFor(storage, sub, clock.wallMs()))
          store.deleteById(sub.subscriptionId);
        return false;
      });
      await runBounded(due, MAX_CONCURRENCY, deliverOne);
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
          await drain();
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
  retryTimer = setInterval(() => {
    if (!stopping.signal.aborted && pendingBySub.size > 0) void runLoop();
  }, RETRY_SWEEP_MS);
  retryTimer.unref?.();

  async function stop(): Promise<void> {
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
    await running;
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
    stop,
    [Symbol.asyncDispose]: stop,
  };
}
