// Scope: the port for the one governed outbound budget every attempt shares
// (ADR-0021, design/hub-resilience.md). An attempt reserves before it sends, so a
// probe and a failed call are charged like any other; its settlement is idempotent,
// so each reservation is charged once whoever reports it, and a late or repeated
// report charges nothing more.
import type { Outcome } from "./outcome.ts";

/** How long one allowance of requests lasts. */
export const BUDGET_WINDOW_MS = 3_600_000;

/** A time this far ahead was written by a clock that ran ahead: the budget and
 * the sources name none later. Waiting for it could close a source for years. */
export const FAR_AHEAD_MS = 2 * BUDGET_WINDOW_MS;

export type AttemptKind = "call" | "probe";

export interface AttemptRequest {
  readonly key: string;
  readonly kind: AttemptKind;
  /** The cost in the budget's own whole units. */
  readonly cost: number;
  /** The caller's own unique identity for this attempt, to reconcile its reserve. */
  readonly requestId: string;
}

export interface Reservation {
  readonly id: string;
  readonly cost: number;
  /** A windowed reservation must be checked again at the send. */
  canSend?(): boolean;
}

export type BudgetRefusalCode = "budget-exhausted" | "budget-unavailable";

/** A refusal, with the wall time the budget names for its reset when it trusts one. */
export interface BudgetRefusal {
  readonly resetAtMs: number | null;
}

export interface Settlement {
  /** Whether a request left the process. An unsent reservation is refunded; a sent or uncertain one stays charged. */
  readonly sent: boolean;
}

export interface OutboundBudget {
  reserve(
    request: AttemptRequest,
    signal?: AbortSignal,
  ): Promise<Outcome<Reservation, BudgetRefusalCode, BudgetRefusal>>;
  /**
   * Settle a reservation. The first settlement decides the charge; every later one
   * of the same reservation is a no-op reporting `firstSettlement: false`.
   * `signal` aborts when the caller's deadline or cancellation ends the wait.
   */
  settle(
    reservationId: string,
    settlement: Settlement,
    signal?: AbortSignal,
  ): Promise<
    Outcome<
      { firstSettlement: boolean },
      "reservation-unknown" | "budget-unavailable"
    >
  >;
  /**
   * Settle the reservation reserved for `request`: a reserve whose answer
   * was lost is reconciled by the caller's own attempt identity, so identical
   * attempts never settle each other. A bounded record keeps recent request
   * identities alongside the bounded reservation ledger. A request with no
   * retained reservation is unknown: the budget settles nothing and reports
   * `reservation-unknown`, so a reconciliation that arrives before its
   * reserve or after its record is evicted stays owed until a retained
   * reservation settles it, and a repeated settlement never charges or
   * refunds twice. An evicted identity is forgotten, so a reused identity
   * starts fresh.
   */
  settleRequest(
    request: AttemptRequest,
    settlement: Settlement,
    signal?: AbortSignal,
  ): Promise<
    Outcome<
      { firstSettlement: boolean },
      "reservation-unknown" | BudgetRefusalCode,
      Partial<BudgetRefusal>
    >
  >;
}
