/** Which registered roots enclose which, read from a store that other processes write to. */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { failureFields, swallow } from "../../../../plugin/shared/errors.ts";
import { log } from "../../../../plugin/shared/log.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import { visitFixtureRegistryNames } from "./fixture-registry-index.ts";

/** Every registered root and the registrations holding it, read once for a proof batch. */
export interface FixtureEnclosureIndex {
  roots: Map<string, Set<string>>;
  /** The roots each registration holds, so retiring one touches only those. */
  held: Map<string, Set<string>>;
  /** The change time of each folder that was read long enough after it to show any later change. */
  settled: Map<string, bigint>;
  /** False when a folder could not be read as a registration, so some root is unknown. */
  complete: boolean;
}
export interface CachedFixtureEnclosure {
  index: FixtureEnclosureIndex;
  witness: StoreWitness | null;
  at: bigint;
}

export function unreadFixtureEnclosure(): FixtureEnclosureIndex {
  return {
    roots: new Map(),
    held: new Map(),
    settled: new Map(),
    complete: false,
  };
}

/** A collector's first read holds no lock; a later one reads only what changed since. */
const ENCLOSURE_MS = 120_000;

function hold(
  index: FixtureEnclosureIndex,
  registry: string,
  roots: Iterable<string>,
): void {
  const own = new Set(roots);
  if (own.size > 0) index.held.set(registry, own);
  for (const root of own) {
    const holders = index.roots.get(root) ?? new Set<string>();
    index.roots.set(root, holders.add(registry));
  }
}

/**
 * Read the roots each registration holds with `read`, which returns null for
 * a folder that is no readable registration. That, or a read past its time
 * bound, leaves the index incomplete rather than guessing. A folder whose
 * change time is the one `previous` settled on keeps what was read then.
 */
export function readFixtureEnclosure(
  store: string,
  read: (registry: string) => string[] | "vanished" | null,
  deadline = performance.now() + ENCLOSURE_MS,
  previous?: FixtureEnclosureIndex,
): FixtureEnclosureIndex {
  const index = { ...unreadFixtureEnclosure(), complete: true };
  const visit = (registry: string): void => {
    // Before the read, so a change during it shows as a later time.
    const changed = lstatSync(registry, {
      bigint: true,
      throwIfNoEntry: false,
    })?.mtimeNs;
    if (changed === undefined) return;
    if (previous?.settled.get(registry) === changed) {
      index.settled.set(registry, changed);
      hold(index, registry, previous.held.get(registry) ?? []);
      return;
    }
    const at = BigInt(currentMs()) * 1_000_000n;
    const roots = read(registry);
    if (roots === "vanished") return;
    if (roots === null) {
      index.complete = false;
      return;
    }
    hold(index, registry, roots);
    if (at - changed > RACY_NS) index.settled.set(registry, changed);
  };
  try {
    const visited = visitFixtureRegistryNames(store, (name) => {
      if (performance.now() > deadline) return false;
      visit(join(store, name));
      return true;
    });
    index.complete &&= visited;
  } catch (error) {
    log.warn("Cannot inspect fixture registration enclosure", {
      store,
      ...failureFields(error),
    });
    index.complete = false;
  }
  return index;
}

/** How long reading every registration folder's change time may take. */
const WITNESS_MS = 30_000;
/** What the store looked like when an index was read: entry count and newest registration-folder change. */
export interface StoreWitness {
  entries: number;
  newestNs: bigint;
}
export const RACY_NS = 2_000_000_000n;
/** Null when the store cannot be summarized inside its time bound. Scope files land by atomic rename, so adding one moves its folder's change time. */
export function storeWitness(store: string): StoreWitness | null {
  try {
    const deadline = performance.now() + WITNESS_MS;
    let newestNs = 0n;
    let entries = 0;
    const complete = visitFixtureRegistryNames(store, (name) => {
      if (performance.now() > deadline) return false;
      entries++;
      const stat = lstatSync(join(store, name), {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (stat && stat.mtimeNs > newestNs) newestNs = stat.mtimeNs;
      return true;
    });
    return complete ? { entries, newestNs } : null;
  } catch (error) {
    swallow(
      error,
      "an unreadable store has no witness, so its index is read again",
    );
    return null;
  }
}

/**
 * Account for registrations the caller itself just removed, so the next
 * batch's witness still matches without reading the index again. Removing a
 * folder moves no other folder's change time, and the cached newest time only
 * ever bounds from above, so an external addition still shows as a newer one.
 */
export function withoutRetired(
  cached: CachedFixtureEnclosure,
  retired: string[],
): CachedFixtureEnclosure {
  const gone = new Set(retired);
  for (const registry of gone) {
    for (const root of cached.index.held.get(registry) ?? []) {
      const holders = cached.index.roots.get(root);
      holders?.delete(registry);
      if (holders?.size === 0) cached.index.roots.delete(root);
    }
    cached.index.held.delete(registry);
    cached.index.settled.delete(registry);
  }
  return {
    ...cached,
    witness: cached.witness && {
      ...cached.witness,
      entries: cached.witness.entries - gone.size,
    },
  };
}
