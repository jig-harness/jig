// Scope: shared state for the non-blocking Web Push delivery worker: one
// opening lookup per repository per drain pass, in-flight send tracking, and
// grouping helpers.
import type { OpenedPull } from "../storage/publication.ts";

export type OpeningsFor = (
  workIds: Iterable<string>,
) => ReadonlyMap<string, readonly OpenedPull[]>;

export interface OpeningsReader {
  readonly for: OpeningsFor;
  /** Forget this pass's reads after the feed advanced under them. */
  reset(): void;
}

interface OpeningStore {
  openedPullsIn(
    forge: string,
    repository: string,
  ): ReadonlyMap<string, readonly OpenedPull[]>;
}

/** Shares one opening lookup per repository across all the pull requests in a
 * drain pass, so a batch of changed pull requests reads the opening effects
 * once instead of once per pull request. */
export function openingsReader(storage: OpeningStore): OpeningsReader {
  const byRepo = new Map<string, ReadonlyMap<string, readonly OpenedPull[]>>();
  return {
    for: (workIds) => {
      const found = new Map<string, readonly OpenedPull[]>();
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
        for (const id of ids) found.set(id, openings.get(id) ?? []);
      }
      return found;
    },
    reset() {
      byRepo.clear();
    },
  };
}

export class InFlightTracker {
  readonly #bySub = new Map<string, Set<AbortController>>();
  readonly #byViewer = new Map<string, Set<AbortController>>();

  track(
    viewer: string,
    subId: string,
    parentSignal: AbortSignal,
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
      signal: AbortSignal.any([parentSignal, controller.signal]),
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
