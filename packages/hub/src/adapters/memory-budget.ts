// Scope: the in-memory outbound budget, the isolated storage behind the shared budget port
// until the hub's database adapters land. A reservation is charged when made; the first
// settlement keeps the charge when a request left the process (or might have) and refunds
// it when none did; every later settlement of the same reservation is a no-op. The
// balance is kept in one number, a named reset refills it when the supplied clock reaches
// that wall time, and only a bounded number of settled reservations keep their record.
// A request settled before its reservation exists keeps that settlement in a bounded
// early window: an unsent late reserve is refused and a sent one charged once, and the
// oldest early record becomes a settled record when the window is full so a reserve
// that never arrives cannot block a new settlement. The compact settled record keeps
// each request identity for the budget's life, so a reservation evicted from the
// bounded ledger is unknown and a reused identity is refused, never a new settlement.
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
  // Requests settled before their reservation arrived, by their settlement.
  // Retained until that reserve terminates or the bounded early window
  // releases the oldest record, so a late reserve cannot charge a request
  // already settled unsent without blocking a settlement forever.
  const earlySettlements = new Map<string, boolean>();
  // Settled request identities whose reservation is not retained: a released
  // early settlement, by whether a late reserve charges or is refused, or a
  // reservation evicted from the bounded ledger. Kept for the budget's life,
  // so an evicted identity is unknown and a reused identity is refused.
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

  /** Remember a settled request identity whose reservation is not retained. */
  function rememberSettled(
    requestId: string,
    kind: "early-sent" | "early-unsent" | "evicted",
  ): void {
    settledRequests.set(requestId, kind);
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
      if (settled === "evicted" || settled === "early-unsent")
        return Promise.resolve(
          failed("budget-unavailable", { resetAtMs: nextReset() }),
        );
      const early = earlySettlements.get(request.requestId);
      if (early === false) {
        earlySettlements.delete(request.requestId);
        rememberSettled(request.requestId, "early-unsent");
        return Promise.resolve(
          failed("budget-unavailable", { resetAtMs: nextReset() }),
        );
      }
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
      const sentEarly = early === true || settled === "early-sent";
      const entry: LedgerEntry = {
        id,
        requestId: request.requestId,
        key: request.key,
        kind: request.kind,
        cost: request.cost,
        state: sentEarly ? "sent" : "reserved",
      };
      entries.set(id, entry);
      byRequest.set(entry.requestId, id);
      if (early === true) earlySettlements.delete(request.requestId);
      chargedUnits += request.cost;
      if (!sentEarly) counted.add(id);
      trim();
      return Promise.resolve(ok({ id, cost: request.cost }));
    },
    settle(reservationId, settlement) {
      refill();
      return Promise.resolve(settleOne(reservationId, settlement));
    },
    settleRequest(requestId, settlement) {
      refill();
      const reservationId = byRequest.get(requestId);
      if (reservationId !== undefined)
        return Promise.resolve(settleOne(reservationId, settlement));
      const settled = settledRequests.get(requestId);
      if (settled !== undefined)
        return Promise.resolve(
          settled === "evicted"
            ? failed("reservation-unknown")
            : ok({ firstSettlement: false }),
        );
      if (earlySettlements.has(requestId))
        return Promise.resolve(ok({ firstSettlement: false }));
      if (earlySettlements.size >= retained) {
        const oldest = earlySettlements.keys().next().value;
        if (oldest !== undefined) {
          const sent = earlySettlements.get(oldest) === true;
          earlySettlements.delete(oldest);
          rememberSettled(oldest, sent ? "early-sent" : "early-unsent");
        }
      }
      earlySettlements.set(requestId, settlement.sent);
      return Promise.resolve(ok({ firstSettlement: true }));
    },
  };
}
