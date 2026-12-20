// Scope: the port for the circuit breaker's durable records. It models the serialized
// writer of design/hub-resilience.md, "One permit per probe": `transact` runs one
// decision against the latest record of a key with no other writer between the read
// and the write (SQLite's `BEGIN IMMEDIATE`, a locked partition head in PostgreSQL),
// so a contender that lost finds the winner's record and draws no new delay.
// The decision is synchronous and calls no dependency.
import type { BreakerRecord } from "./breaker.ts";
import type { Outcome } from "./outcome.ts";

/** What one decision returns: the record to write (null to keep the current one) and its answer. */
export interface Decision<Answer> {
  readonly next: BreakerRecord | null;
  readonly answer: Answer;
}

export type StoreFailureCode = "store-unavailable";

export interface BreakerStore {
  /** The latest record of a key. A key never written is closed in the store's recovery epoch. */
  read(
    key: string,
    signal?: AbortSignal,
  ): Promise<Outcome<BreakerRecord, StoreFailureCode>>;
  /**
   * Run `decide` serialized against the latest record. A returned `next` is stored
   * with the next revision; the answer is returned either way. `signal` aborts
   * when the caller's deadline or cancellation ends the wait: an adapter checks it
   * immediately before it commits and rolls back when it has aborted, because the
   * caller has been told the call failed. A commit already in flight at that moment
   * may still apply, so such a failure means "outcome unknown", not "not applied".
   */
  transact<Answer>(
    key: string,
    decide: (current: BreakerRecord) => Decision<Answer>,
    signal?: AbortSignal,
  ): Promise<Outcome<Answer, StoreFailureCode>>;
}
