// Scope: the in-memory outbound budget, the isolated storage behind the shared budget port
// until the hub's database adapters land. A reservation is charged when made; the first
// settlement keeps the charge when a request left the process (or might have) and refunds
// it when none did; every later settlement of the same reservation is a no-op. The
// balance is kept in one number, a named reset refills it when the supplied clock reaches
// that wall time, and only a bounded number of settled reservations keep their record.
// A bounded settled-request record keeps recent request identities: an early sent
// settlement charges its attempt's cost through the capacity check before acknowledging
// it and an early unsent one charges nothing, a late reserve of any settled identity is
// refused, a reservation evicted from the bounded ledger is unknown, and an identity
// older than the bounded record is forgotten, so a reused identity starts fresh.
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
  /** How many settled reservations keep their idempotent record. */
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
  // Recent settled request identities whose reservation is not retained: an
  // early settlement awaiting its late reserve, by whether that reserve
  // charges or is refused, or a reservation evicted from the bounded ledger.
  // Bounded alongside the retained reservations, so an identity older than
  // the record is forgotten and treated as fresh.
  const settledRequests = new Map<
    string,
    "early-sent" | "early-unsent" | "evicted"
  >();
  // The reservations whose cost sits in the current balance.
  const counted = new Set<string>();
  let chargedUnits = 0;
  let nextId = 1;
  let resetAtMs =
    options.clock === undefined || options.trust === undefined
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
    if (!Number.isSafeInteger(now) || now < resetAtMs) return;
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

  /** Remember a settled request identity within the bounded record. */
  function rememberSettled(
    requestId: string,
    kind: "early-sent" | "early-unsent" | "evicted",
  ): void {
    settledRequests.set(requestId, kind);
    while (settledRequests.size > retained) {
      const oldest = settledRequests.keys().next().value;
      if (oldest === undefined) break;
      settledRequests.delete(oldest);
    }
  }

  /** Keep at most `retained` settled reservations; unsettled ones stay until they settle. */
  function trim(): void {
    if (entries.size <= retained) return;
    for (const [id, entry] of entries) {
      if (entries.size <= retained) break;
      if (entry.state === "reserved") continue;
      entries.delete(id);
      byRequest.delete(entry.requestId);
      rememberSettled(entry.requestId, "evicted");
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
      if (
        typeof request.requestId !== "string" ||
        request.requestId.length === 0 ||
        byRequest.has(request.requestId)
      )
        return Promise.resolve(
          failed("budget-unavailable", { resetAtMs: nextReset() }),
        );
      const settled = settledRequests.get(request.requestId);
      if (settled !== undefined)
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
      const reservationId = byRequest.get(request.requestId);
      if (reservationId !== undefined)
        return Promise.resolve(settleOne(reservationId, settlement));
      const settled = settledRequests.get(request.requestId);
      if (settled === "evicted")
        return Promise.resolve(failed("reservation-unknown"));
      if (settled !== undefined)
        return Promise.resolve(ok({ firstSettlement: false }));
      if (
        typeof request.requestId !== "string" ||
        request.requestId.length === 0
      )
        return Promise.resolve(
          failed("budget-unavailable", { resetAtMs: nextReset() }),
        );
      if (!settlement.sent) {
        rememberSettled(request.requestId, "early-unsent");
        return Promise.resolve(ok({ firstSettlement: true }));
      }
      if (
        !Number.isSafeInteger(request.cost) ||
        request.cost < 0 ||
        chargedUnits + request.cost > options.capacity
      )
        return Promise.resolve(
          failed("budget-exhausted", { resetAtMs: nextReset() }),
        );
      rememberSettled(request.requestId, "early-sent");
      chargedUnits += request.cost;
      return Promise.resolve(ok({ firstSettlement: true }));
    },
  };
}
