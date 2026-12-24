// Scope: feed scanning, shared opening reads and in-flight send tracking
// for the non-blocking Web Push delivery worker.
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { SharedPullOpenings } from "../storage/publication.ts";
import type { PushStore } from "./store.ts";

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
  const byRepo = new Map<string, ReadonlyMap<string, SharedPullOpenings>>();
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
        let openings = byRepo.get(key);
        if (!openings) {
          openings = storage.openedPullsIn(forge, repository);
          byRepo.set(key, openings);
        }
        for (const id of ids) found.set(id, openings.get(id) ?? NO_OPENINGS);
      }
      return found;
    },
    reset() {
      byRepo.clear();
    },
  };
}

/** Awaits `work`; once `budgetMs` passes first, calls `expire` and keeps
 * waiting for `work` to settle. */
export async function drainWithin(
  work: Promise<void>,
  budgetMs: number,
  expire: () => void,
): Promise<void> {
  let budget: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<false>((resolve) => {
    budget = setTimeout(() => resolve(false), Math.max(0, budgetMs));
  });
  try {
    if (await Promise.race([work.then(() => true), ended])) return;
  } finally {
    clearTimeout(budget);
  }
  expire();
  await work;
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
