// Scope: the circuit breaker's store and the grants of the outbound budget on
// the Hub's recovered storage. Each change is one decision of the coordinator:
// appended to the independent recovery log, then committed. A coordinator that
// is paused or fenced, a damaged record and a record of another registration
// all answer that the store is unavailable, so nothing is sent on a guess.
import {
  type BreakerRecord,
  initialRecord,
  resumeStopped,
} from "../core/breaker.ts";
import type {
  BreakerRegistry,
  KeyRegistration,
} from "../core/breaker-registry.ts";
import type { BreakerStore, StoreFailureCode } from "../core/breaker-store.ts";
import type { HubClock } from "../core/clock.ts";
import { recoverKey } from "../core/governed-call.ts";
import { failed, ok, type Outcome } from "../core/outcome.ts";
import {
  HubStorageError,
  type OutboundGrant,
  type RecoveredHubStorage,
} from "../storage/index.ts";
import type { GrantBlock } from "./window-budget.ts";

/** What these adapters use of the recovered storage. */
export type OutboundStorage = Pick<
  RecoveredHubStorage,
  "breakerRecord" | "decideBreaker" | "grantOutbound" | "fence" | "serving"
>;

export interface RecoveredOutboundOptions {
  readonly storage: OutboundStorage;
  readonly registry: BreakerRegistry;
  readonly clock: HubClock;
  /** Optional mapping from scoped outbound keys to legacy unscoped keys whose
   * same-destination holds and grants carry over across key renames. */
  readonly legacyKeys?: ReadonlyMap<string, string>;
  /** Told once about each way a key's storage fails. `invalid-database` is a
   * record that cannot be read, `storage-error` the database itself. */
  readonly onFault?: (key: string, code: HubStorageError["code"]) => void;
}

/** Run one storage operation. A failure of the storage is an answer here. */
function guarded({ storage, registry, onFault }: RecoveredOutboundOptions) {
  const reported = new Set<string>();

  function report(key: string, { code }: HubStorageError) {
    const fault = `${code} ${key}`;
    if (reported.has(fault)) return;
    reported.add(fault);
    onFault?.(key, code);
  }

  return async <Value>(
    key: string,
    signal: AbortSignal | undefined,
    run: (
      registration: KeyRegistration,
    ) => Promise<Value | undefined> | Value | undefined,
  ): Promise<Value | undefined> => {
    const registration = registry.get(key);
    if (!registration || signal?.aborted || !storage.serving())
      return undefined;
    try {
      return await run(registration);
    } catch (error) {
      if (!(error instanceof HubStorageError)) throw error;
      report(key, error);
      return undefined;
    }
  };
}

const unavailable = failed("store-unavailable");

/** The store over the records as they are, whichever epoch wrote them. */
function storedRecords(options: RecoveredOutboundOptions): BreakerStore {
  const { storage, clock, legacyKeys } = options;
  const { recoveryEpoch } = storage.fence;
  const attempt = guarded(options);
  const targetOf = (key: string, destination: string) => {
    const legacyKey = legacyKeys?.get(key);
    return legacyKey === undefined
      ? { key, destination }
      : { key, destination, legacyKey };
  };

  /** A key without a record was never held. */
  function current(key: string, stored: BreakerRecord | undefined) {
    if (stored && stored.recoveryEpoch > recoveryEpoch)
      throw new HubStorageError(
        "invalid-database",
        "a breaker record is ahead of the recovery epoch",
      );
    return stored ?? initialRecord(key, recoveryEpoch);
  }

  return {
    async read(key, signal) {
      const record = await attempt(key, signal, ({ destination }) =>
        current(key, storage.breakerRecord(targetOf(key, destination))),
      );
      return record ? ok(record) : unavailable;
    },
    async transact<Answer>(
      key: string,
      decide: Parameters<BreakerStore["transact"]>[1],
      signal?: AbortSignal,
    ): Promise<Outcome<Answer, StoreFailureCode>> {
      const decided = await attempt(key, signal, ({ destination }) =>
        storage.decideBreaker(
          targetOf(key, destination),
          clock.wallMs,
          (stored) => decide(current(key, stored)),
          signal,
        ),
      );
      return decided?.ok ? ok(decided.answer as Answer) : unavailable;
    },
  };
}

/**
 * The breaker's records on recovered storage. A restore raises the recovery
 * epoch, so each key is moved to the epoch of this process before its first
 * answer: nothing is sent on a record from before the restore. A key that an
 * earlier process stopped checking, or held until a time far ahead, becomes due
 * for a check again. A key that could not be moved stays unavailable, and the next caller tries again.
 */
export function createRecoveredBreakerStore(
  options: RecoveredOutboundOptions,
): BreakerStore {
  const { storage, registry, clock } = options;
  const store = storedRecords(options);
  const moved = new Map<string, Promise<boolean>>();

  /** Let this process check a key that an earlier one stopped checking. */
  const resume = (key: string) =>
    store.transact(key, (current) => {
      const registration = registry.get(key);
      const moment = { nowMs: clock.wallMs(), sample: () => clock.sample() };
      const next = registration && resumeStopped(current, registration, moment);
      return { next: next ?? null, answer: next !== null };
    });

  async function move(key: string): Promise<boolean> {
    const deps = { clock, registry, store };
    const { recoveryEpoch } = storage.fence;
    const done =
      (await recoverKey(deps, key, recoveryEpoch)).ok && (await resume(key)).ok;
    if (!done) moved.delete(key);
    return done;
  }

  function ready(key: string): Promise<boolean> {
    const waiting = moved.get(key) ?? move(key);
    moved.set(key, waiting);
    return waiting;
  }

  return {
    read: async (key, signal) =>
      (await ready(key)) ? store.read(key, signal) : unavailable,
    transact: async (key, decide, signal) =>
      (await ready(key)) ? store.transact(key, decide, signal) : unavailable,
  };
}

/** Grant blocks of the hourly budget on recovered storage. */
export function recoveredBlocks(
  options: RecoveredOutboundOptions,
  budgetParents: ReadonlyMap<
    string,
    NonNullable<OutboundGrant["parent"]>
  > = new Map(),
): GrantBlock {
  const { storage, clock, legacyKeys } = options;
  const attempt = guarded(options);
  const withLegacy = <T extends { readonly key: string }>(entry: T) => {
    const legacyKey = legacyKeys?.get(entry.key);
    return legacyKey === undefined ? entry : { ...entry, legacyKey };
  };
  return async ({ key, ...block }, signal) => {
    const rawParent = budgetParents.get(key);
    const parent = rawParent && {
      ...withLegacy(rawParent),
      ...(rawParent.reserve ? { reserve: withLegacy(rawParent.reserve) } : {}),
    };
    const granted = await attempt(
      parent?.key ?? key,
      signal,
      ({ destination }) =>
        storage.grantOutbound(
          {
            ...withLegacy({ key }),
            destination,
            ...block,
            nowMs: clock.wallMs(),
            ...(parent ? { parent } : {}),
          },
          signal,
        ),
    );
    return granted?.ok ? granted.answer : undefined;
  };
}
