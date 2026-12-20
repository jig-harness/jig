// Scope: the in-memory outbound budget: what one process has reserved, sent and refunded.
// window-budget.ts gives each hour one, out of the blocks that were granted. A reservation is charged when made; the first
// settlement keeps the charge when a request left the process (or might have) and refunds
// it when none did; every later settlement of the same reservation is a no-op. The
// balance is kept in one number, a named reset refills it when the supplied clock reaches
// that wall time (a reset that is not a safe integer is ignored), and only a bounded
// number of settled reservations keep their record. A reservation still waiting to
// settle is never evicted: the same bound caps how many may wait at once, whatever
// their cost, and a reserve beyond it is refused. A capacity that is not a
// non-negative safe integer refuses every reservation rather than admitting them
// unchecked.
// The bounded ledger is the only request-identity record: an identity with no
// retained reservation is unknown, so `settleRequest` settles nothing and reports
// `reservation-unknown` instead of charging or acknowledging it, a reconciliation
// before its reserve arrives or after its record is evicted stays owed until a
// retained reservation settles it, and an evicted identity is forgotten, so a
// reused identity starts fresh.
import type { HubClock, TimeTrust } from "../core/clock.ts";
import { type Outcome, failed, ok } from "../core/outcome.ts";
import type {
  AttemptKind,
  OutboundBudget,
  Settlement,
} from "../core/outbound-budget.ts";

export interface LedgerEntry {
  readonly id: string;
  readonly requestId: string;
  readonly key: string;
  readonly kind: AttemptKind;
  readonly cost: number;
  readonly state: "reserved" | "sent" | "refunded";
}

export interface MemoryBudget extends OutboundBudget {
  /** Units currently charged. */
  charged(): number;
  /** Reservations still retained, in order, with what became of them. */
  ledger(): readonly LedgerEntry[];
}

const DEFAULT_RETAINED = 1_024;

export function createMemoryBudget(options: {
  /** The units available. */
  readonly capacity: number;
  /** The wall time the budget names for its next refill, when it trusts one. */
  readonly resetAtMs?: number;
  /** The clock that tells when a named reset has passed; without one no reset is trusted. */
  readonly clock?: HubClock;
  /** The time trust that must vouch for a reading before a reset clears the balance. */
  readonly trust?: TimeTrust;
  /** How many reservations keep their record, and how many may wait to settle at once. */
  readonly maxRetainedReservations?: number;
}): MemoryBudget {
  const retained =
    typeof options.maxRetainedReservations === "number" &&
    Number.isSafeInteger(options.maxRetainedReservations) &&
    options.maxRetainedReservations >= 1
      ? options.maxRetainedReservations
      : DEFAULT_RETAINED;
  const entries = new Map<string, LedgerEntry>();
  // Each retained request identity to its reservation id.
  const byRequest = new Map<string, string>();
  // The reservations whose cost sits in the current balance.
  const counted = new Set<string>();
  let chargedUnits = 0;
  // Reservations still waiting for their first settlement.
  let pending = 0;
  let nextId = 1;
  let resetAtMs =
    options.clock === undefined ||
    options.trust === undefined ||
    !Number.isSafeInteger(options.resetAtMs)
      ? undefined
      : options.resetAtMs;
  let refilled = false;

  /** A reset the budget names has passed on trusted time: the balance is refilled. */
  function refill(): void {
    if (
      refilled ||
      resetAtMs === undefined ||
      options.clock === undefined ||
      options.trust === undefined ||
      !options.trust.check().ok
    )
      return;
    const now = options.clock.wallMs();
    if (
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(resetAtMs) ||
      now < resetAtMs
    )
      return;
    refilled = true;
    // Settled charges from the old window clear; a reservation still waiting
    // to settle stays charged against the new window, so its late settlement
    // cannot spend the window again and the window cannot be spent unseen.
    chargedUnits = 0;
    for (const id of [...counted]) {
      const entry = entries.get(id);
      if (entry?.state === "reserved") chargedUnits += entry.cost;
      else counted.delete(id);
    }
    // The next window's reset is unknown, so none is advertised.
    resetAtMs = undefined;
  }

  /**
   * Keep at most `retained` reservations. One still waiting to settle stays
   * until it settles, whatever its cost; `reserve` refuses once `retained` are
   * waiting, so the settled ones can always be trimmed to the bound.
   */
  function trim(): void {
    if (entries.size <= retained) return;
    for (const [id, entry] of entries) {
      if (entries.size <= retained) break;
      if (entry.state === "reserved") continue;
      entries.delete(id);
      byRequest.delete(entry.requestId);
      counted.delete(id);
    }
  }

  function nextReset(): number | null {
    return resetAtMs !== undefined && options.clock !== undefined
      ? resetAtMs
      : null;
  }

  function settleOne(
    reservationId: string,
    settlement: Settlement,
  ): Outcome<{ firstSettlement: boolean }, "reservation-unknown"> {
    const entry = entries.get(reservationId);
    if (entry === undefined) return failed("reservation-unknown");
    if (entry.state !== "reserved") return ok({ firstSettlement: false });
    const state = settlement.sent ? "sent" : "refunded";
    entries.set(reservationId, { ...entry, state });
    pending -= 1;
    if (counted.has(reservationId)) {
      counted.delete(reservationId);
      if (state === "refunded") chargedUnits -= entry.cost;
    }
    trim();
    return ok({ firstSettlement: true });
  }

  return {
    charged: () => {
      refill();
      return chargedUnits;
    },
    ledger: () => [...entries.values()],
    reserve(request) {
      refill();
      if (!Number.isSafeInteger(options.capacity) || options.capacity < 0)
        return Promise.resolve(
          failed("budget-unavailable", { resetAtMs: nextReset() }),
        );
      if (
        typeof request.requestId !== "string" ||
        request.requestId.length === 0 ||
        byRequest.has(request.requestId) ||
        pending >= retained
      )
        return Promise.resolve(
          failed("budget-unavailable", { resetAtMs: nextReset() }),
        );
      if (
        !Number.isSafeInteger(request.cost) ||
        request.cost < 0 ||
        chargedUnits + request.cost > options.capacity
      )
        return Promise.resolve(
          failed("budget-exhausted", { resetAtMs: nextReset() }),
        );
      const id = `reservation-${nextId}`;
      nextId += 1;
      const entry: LedgerEntry = {
        id,
        requestId: request.requestId,
        key: request.key,
        kind: request.kind,
        cost: request.cost,
        state: "reserved",
      };
      entries.set(id, entry);
      byRequest.set(entry.requestId, id);
      pending += 1;
      chargedUnits += request.cost;
      counted.add(id);
      trim();
      return Promise.resolve(ok({ id, cost: request.cost }));
    },
    settle(reservationId, settlement) {
      refill();
      return Promise.resolve(settleOne(reservationId, settlement));
    },
    settleRequest(request, settlement) {
      refill();
      if (
        typeof request.requestId !== "string" ||
        request.requestId.length === 0
      )
        return Promise.resolve(
          failed("budget-unavailable", { resetAtMs: nextReset() }),
        );
      const reservationId = byRequest.get(request.requestId);
      if (reservationId === undefined)
        return Promise.resolve(failed("reservation-unknown"));
      return Promise.resolve(settleOne(reservationId, settlement));
    },
  };
}
