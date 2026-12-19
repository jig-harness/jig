// Scope: the in-memory outbound budget, the isolated storage behind the shared budget port
// until the hub's database adapters land. A reservation is charged when made; the first
// settlement keeps the charge when a request left the process (or might have) and refunds
// it when none did; every later settlement of the same reservation is a no-op. The
// balance is kept in one number, a named reset refills it when the supplied clock reaches
// that wall time, and only a bounded number of settled reservations keep their record.
import type { HubClock, TimeTrust } from "../core/clock.ts";
import { failed, ok } from "../core/outcome.ts";
import type { AttemptKind, OutboundBudget } from "../core/outbound-budget.ts";

export interface LedgerEntry {
  readonly id: string;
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
    chargedUnits = 0;
    counted.clear();
    // The next window's reset is unknown, so none is advertised.
    resetAtMs = undefined;
  }

  /** Keep at most `retained` settled reservations; unsettled ones stay until they settle. */
  function trim(): void {
    if (entries.size <= retained) return;
    for (const [id, entry] of entries) {
      if (entries.size <= retained) break;
      if (entry.state === "reserved") continue;
      entries.delete(id);
    }
  }

  function nextReset(): number | null {
    return resetAtMs !== undefined && options.clock !== undefined
      ? resetAtMs
      : null;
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
        !Number.isSafeInteger(request.cost) ||
        request.cost < 0 ||
        chargedUnits + request.cost > options.capacity
      )
        return Promise.resolve(
          failed("budget-exhausted", { resetAtMs: nextReset() }),
        );
      const id = `reservation-${nextId}`;
      nextId += 1;
      entries.set(id, {
        id,
        key: request.key,
        kind: request.kind,
        cost: request.cost,
        state: "reserved",
      });
      counted.add(id);
      chargedUnits += request.cost;
      trim();
      return Promise.resolve(ok({ id, cost: request.cost }));
    },
    settle(reservationId, settlement) {
      refill();
      const entry = entries.get(reservationId);
      if (entry === undefined)
        return Promise.resolve(failed("reservation-unknown"));
      if (entry.state !== "reserved")
        return Promise.resolve(ok({ firstSettlement: false }));
      const state = settlement.sent ? "sent" : "refunded";
      entries.set(reservationId, { ...entry, state });
      if (counted.has(reservationId)) {
        counted.delete(reservationId);
        if (state === "refunded") chargedUnits -= entry.cost;
      }
      return Promise.resolve(ok({ firstSettlement: true }));
    },
  };
}
