// Scope: feed scanning, shared opening reads, in-flight send tracking and
// shutdown fencing for the non-blocking Web Push delivery worker.
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import { repositoriesWith } from "../core/viewer/access.ts";
import type { LiveViewerGrant } from "../core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { readable } from "../storage/past-damage.ts";
import type { SharedPullOpenings } from "../storage/publication.ts";
import type { PushCandidateEvent } from "./events.ts";
import { canSeeEvent } from "./recipients.ts";
import type {
  PushStore,
  StoredPendingPush,
  StoredPushSubscription,
} from "./store.ts";
import type { PushSendOutcome } from "./transport.ts";

const TRANSITIONS_PER_TURN = 64;
const DELTA_BATCH_LIMIT = 500;
const MAX_DELTA_BATCHES_PER_DRAIN = 20;

export interface DeltaScan {
  cursor: number;
  readonly work: Map<string, number>;
  /** The part of `work` that a passed time changed, not a decision. */
  readonly lapsed: Set<string>;
}

export const newScan = (cursor: number): DeltaScan => ({
  cursor,
  work: new Map(),
  lapsed: new Set(),
});

/** The changed work whose present state no decision recorded. */
export const lapsedWork = ({ work, lapsed }: DeltaScan) =>
  new Map([...work].filter(([workId]) => lapsed.has(workId)));

export function scanChangedWork(
  storage: Pick<RecoveredHubStorage, "changedWorkSince">,
  scan: DeltaScan,
  sinceAtMs: number,
  nowMs: number,
): "caught-up" | "truncated" | "gap" {
  for (let i = 0; i < MAX_DELTA_BATCHES_PER_DRAIN; i += 1) {
    const batch = storage.changedWorkSince(
      scan.cursor,
      DELTA_BATCH_LIMIT,
      i === 0 ? sinceAtMs : undefined,
      i === 0 ? nowMs : undefined,
    );
    if (!batch) return "gap";
    for (const [workId, serial] of batch.work) {
      scan.work.set(workId, Math.max(scan.work.get(workId) ?? 0, serial));
    }
    for (const workId of batch.lapsed ?? []) scan.lapsed.add(workId);
    scan.cursor = batch.serial;
    if (!batch.truncated) return "caught-up";
  }
  return "truncated";
}

export function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Take over the keys that decisions kept, a bounded number per turn. The
 * cursor moves only after the last of them, and a key keeps its first serial,
 * so a pass that ends in between is repeated without harm. */
export async function keepTransitionsAfter(
  env: {
    readonly storage: Pick<RecoveredHubStorage, "pushTransitionsAfter">;
    readonly store: Pick<PushStore, "recordTransitionSerials">;
  },
  lastSerial: number,
  nowMs: number,
  signal: AbortSignal,
): Promise<void> {
  const kept = env.storage.pushTransitionsAfter(lastSerial);
  for (let from = 0; from < kept.length; from += TRANSITIONS_PER_TURN) {
    if (from > 0) await yieldTurn();
    if (signal.aborted) return;
    measureLoopWork(() =>
      env.store.recordTransitionSerials(
        kept.slice(from, from + TRANSITIONS_PER_TURN),
        nowMs,
      ),
    );
  }
}

const NO_OPENINGS: SharedPullOpenings = { pulls: [], bases: [], rounds: [] };

export type OpeningsFor = (
  workIds: Iterable<string>,
) => ReadonlyMap<string, SharedPullOpenings>;

export interface OpeningsReader {
  readonly for: OpeningsFor;
  /** Forget this pass's reads after the feed advanced under them. */
  reset(): void;
}

interface OpeningStore {
  openedPullsIn(
    forge: string,
    repository: string,
  ): ReadonlyMap<string, SharedPullOpenings>;
}

/** Shares one opening lookup per repository across all the pull requests in a
 * drain pass, so a batch of changed pull requests reads the opening effects
 * once instead of once per pull request. */
export function openingsReader(storage: OpeningStore): OpeningsReader {
  const byRepo = new Map<
    string,
    ReadonlyMap<string, SharedPullOpenings> | undefined
  >();
  return {
    for: (workIds) => {
      const found = new Map<string, SharedPullOpenings>();
      const repos = new Map<
        string,
        { readonly forge: string; readonly repository: string; ids: string[] }
      >();
      for (const workId of workIds) {
        const [kind, forge, repository] = workId.split(":");
        if (kind !== "pull" || !forge || !repository) continue;
        const key = `${forge}\0${repository}`;
        let group = repos.get(key);
        if (!group) {
          group = { forge, repository, ids: [] };
          repos.set(key, group);
        }
        group.ids.push(workId);
      }
      for (const [key, { forge, repository, ids }] of repos) {
        if (!byRepo.has(key))
          byRepo.set(
            key,
            // Each pull request then looks for its own, past a damaged one.
            readable(() => storage.openedPullsIn(forge, repository)),
          );
        const openings = byRepo.get(key);
        if (!openings) continue;
        for (const id of ids) found.set(id, openings.get(id) ?? NO_OPENINGS);
      }
      return found;
    },
    reset() {
      byRepo.clear();
    },
  };
}

/** Awaits `work` up to `budgetMs`; once the budget passes first, calls `expire`
 * and resolves without waiting for `work`, whose caller fences late work off
 * the stores. Answers whether the budget expired. */
export async function drainWithin(
  work: Promise<void>,
  budgetMs: number,
  expire: () => void,
): Promise<boolean> {
  let budget: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<false>((resolve) => {
    budget = setTimeout(() => resolve(false), Math.max(0, budgetMs));
  });
  const settled = work.then(() => true);
  // Late rejection after an expired budget must not become unhandled.
  settled.catch(() => undefined);
  try {
    if (await Promise.race([settled, ended])) return false;
  } finally {
    clearTimeout(budget);
  }
  expire();
  return true;
}

export class InFlightTracker {
  readonly #bySub = new Map<string, Set<AbortController>>();
  readonly #byViewer = new Map<string, Set<AbortController>>();

  track(
    viewer: string,
    subId: string,
  ): { readonly signal: AbortSignal; readonly release: () => void } {
    const controller = new AbortController();
    const add = (map: Map<string, Set<AbortController>>, key: string) => {
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      set.add(controller);
    };
    add(this.#bySub, subId);
    add(this.#byViewer, viewer);
    return {
      signal: controller.signal,
      release: () => {
        this.#bySub.get(subId)?.delete(controller);
        if (this.#bySub.get(subId)?.size === 0) this.#bySub.delete(subId);
        this.#byViewer.get(viewer)?.delete(controller);
        if (this.#byViewer.get(viewer)?.size === 0)
          this.#byViewer.delete(viewer);
      },
    };
  }

  abortSub(subId: string): void {
    const set = this.#bySub.get(subId);
    if (!set) return;
    for (const controller of set) controller.abort();
  }

  abortAll(): void {
    for (const set of this.#bySub.values())
      for (const controller of set) controller.abort();
  }

  abortViewer(viewer: string): void {
    const set = this.#byViewer.get(viewer);
    if (!set) return;
    for (const controller of set) controller.abort();
  }
}

export function groupByKey<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Late delivery work tried to reach a store after shutdown stopped waiting
 * for the worker. */
export class DeliveryAbandoned extends Error {}

/** Refuses every member access through `target` once `closed` is true, so
 * work left behind by a bounded stop cannot reach a store shutdown is
 * closing. */
export function gatedStores<T extends object>(
  target: T,
  closed: () => boolean,
): T {
  const proxies = new WeakMap<object, object>();
  const wrap = (object: object): object => {
    const existing = proxies.get(object);
    if (existing) return existing;
    const proxy = new Proxy(object, {
      get(holder, property) {
        if (closed()) {
          return () => {
            throw new DeliveryAbandoned();
          };
        }
        const member = Reflect.get(holder, property, holder);
        if (typeof member === "function") {
          return (...args: unknown[]) => Reflect.apply(member, holder, args);
        }
        if (
          member !== null &&
          typeof member === "object" &&
          (Object.getPrototypeOf(member) === Object.prototype ||
            Object.getPrototypeOf(member) === null)
        )
          return wrap(member);
        return member;
      },
    });
    proxies.set(object, proxy);
    return proxy;
  };
  return wrap(target) as T;
}

export async function runBounded<T>(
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
        } catch (error) {
          if (!(error instanceof DeliveryAbandoned)) onError?.();
        }
      }
    }),
  );
}

/** One send still between authorization and settlement; a dispatched send cut
 * off at the shutdown budget records its possible acceptance before stores
 * close. */
export interface ActiveSend {
  readonly sub: StoredPushSubscription;
  readonly events: readonly PushCandidateEvent[];
  dispatched: boolean;
  settled: boolean;
}

/** The sends a delivery worker has in flight. */
export class ActiveSends {
  readonly #sends = new Set<ActiveSend>();

  add(
    sub: StoredPushSubscription,
    events: readonly PushCandidateEvent[],
  ): ActiveSend {
    const send: ActiveSend = { sub, events, dispatched: false, settled: false };
    this.#sends.add(send);
    return send;
  }

  delete(send: ActiveSend): void {
    this.#sends.delete(send);
  }

  /** Runs `record` once for every dispatched send not yet settled. */
  settleDispatched(record: (send: ActiveSend) => void): void {
    for (const send of this.#sends) {
      if (!send.dispatched || send.settled) continue;
      send.settled = true;
      record(send);
    }
  }
}

export function visibleEventsForViewer(
  storage: Parameters<typeof canSeeEvent>[0],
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

export function pendingRowsForViewer(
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

const DEFAULT_TRANSIENT_RETRY_MS = 60_000;

/** Keeps what became of one send. */
export function settleOutcome(input: {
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
