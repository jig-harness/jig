import { clearsByWaiting, failureOf } from "../outbound/failure.ts";
import { FacetReadStopped } from "./facets/bounds.ts";

/** A tracker failure that carries the seconds its `Retry-After` asked for. */
export interface RetryAfter {
  readonly retryAfterSec: number | null;
}

/**
 * Whether a failure says the tracker could not be asked or answered, not
 * that a request was wrong: its failure class (`shared/outbound/failure.ts`)
 * clears by waiting, or a facet read stopped at its deadline.
 */
export function isUnavailable(err: unknown): boolean {
  return (
    err instanceof FacetReadStopped || clearsByWaiting(failureOf(err).code)
  );
}

/**
 * A configured store's health; `unavailable` marks a probe the tracker could
 * not answer, and `fails` says what the failure stops where that is less than
 * every read and write of the facet.
 */
export type StoreHealth =
  | { status: "ok" }
  | { status: "failed"; error: string; unavailable?: boolean; fails?: string };

/** The failed health a thrown probe error stands for. */
export function failedHealth(err: unknown): StoreHealth {
  return {
    status: "failed",
    unavailable: isUnavailable(err),
    error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
  };
}
