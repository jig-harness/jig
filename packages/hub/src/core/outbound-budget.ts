// Scope: the port for the one governed outbound budget every attempt shares
// (ADR-0021, design/hub-resilience.md). An attempt reserves before it sends, so a
// probe and a failed call are charged like any other; its settlement is idempotent,
// so each reservation is charged once whoever reports it, and a late or repeated
// report charges nothing more.
import type { Outcome } from "./outcome.ts";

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
   * Settle the reservation reserved for `requestId`: a reserve whose answer
   * was lost is reconciled by the caller's own attempt identity, so identical
   * attempts never settle each other. A request settled before its
   * reservation arrives keeps that settlement in a bounded early window:
   * a late unsent reserve is refused and a late sent one is charged once.
   * When the window is full the oldest early settlement becomes a retained
   * settled record that keeps answering for it, so a reserve that cannot
   * arrive does not refuse another settlement. An identity whose settled
   * record is retained is never treated as new: a reservation whose record
   * was evicted from the bounded ledger is unknown, and a reused identity
   * is refused.
   */
  settleRequest(
    requestId: string,
    settlement: Settlement,
    signal?: AbortSignal,
  ): Promise<
    Outcome<
      { firstSettlement: boolean },
      "reservation-unknown" | "budget-unavailable"
    >
  >;
}
