// Scope: the in-memory outbound budget, the isolated storage behind the shared budget port
// until the hub's database adapters land. A reservation is charged when made; the first
// settlement keeps the charge when a request left the process (or might have) and refunds
// it when none did; every later settlement of the same reservation is a no-op.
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
  /** Every reservation made, in order, with what became of it. */
  ledger(): readonly LedgerEntry[];
}

export function createMemoryBudget(options: {
  /** The units available. */
  readonly capacity: number;
  /** The wall time the budget names for its next refill, when it trusts one. */
  readonly resetAtMs?: number;
}): MemoryBudget {
  const entries = new Map<string, LedgerEntry>();
  const charged = () => {
    let total = 0;
    for (const entry of entries.values())
      if (entry.state !== "refunded") total += entry.cost;
    return total;
  };
  return {
    charged,
    ledger: () => [...entries.values()],
    reserve(request) {
      if (
        !Number.isSafeInteger(request.cost) ||
        request.cost < 0 ||
        charged() + request.cost > options.capacity
      )
        return Promise.resolve(
          failed("budget-exhausted", { resetAtMs: options.resetAtMs ?? null }),
        );
      const id = `reservation-${entries.size + 1}`;
      entries.set(id, {
        id,
        key: request.key,
        kind: request.kind,
        cost: request.cost,
        state: "reserved",
      });
      return Promise.resolve(ok({ id, cost: request.cost }));
    },
    settle(reservationId, settlement) {
      const entry = entries.get(reservationId);
      if (entry === undefined)
        return Promise.resolve(failed("reservation-unknown"));
      if (entry.state !== "reserved")
        return Promise.resolve(ok({ firstSettlement: false }));
      entries.set(reservationId, {
        ...entry,
        state: settlement.sent ? "sent" : "refunded",
      });
      return Promise.resolve(ok({ firstSettlement: true }));
    },
  };
}
