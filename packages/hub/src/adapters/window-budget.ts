// Scope: the outbound budget of a running Hub: every key has its own number
// of requests for each hour of the Hub clock. It lives in memory until the
// database holds it, so a restart starts the hour again.
import type { HubClock, TimeTrust } from "../core/clock.ts";
import type { OutboundBudget } from "../core/outbound-budget.ts";
import { failed, type Outcome } from "../core/outcome.ts";
import { createMemoryBudget, type MemoryBudget } from "./memory-budget.ts";

const WINDOW_MS = 3_600_000;

export interface WindowBudgetOptions {
  readonly clock: HubClock;
  readonly trust: TimeTrust;
  /** The requests each key may send in one hour. A key left out has none. */
  readonly perHour: Readonly<Record<string, number>>;
}

export function createWindowBudget({
  clock,
  trust,
  perHour,
}: WindowBudgetOptions): OutboundBudget {
  /** The current hour and the one before it, whose requests may still settle. */
  const windows = new Map<number, Map<string, MemoryBudget>>();
  let latest = 0;

  function current(key: string): { slot: string; budget: MemoryBudget } {
    const hour = Math.floor(clock.wallMs() / WINDOW_MS);
    // A clock that steps back must not open an hour again, and one that steps
    // ahead opens none until its time can be trusted.
    if (latest === 0 || (hour > latest && trust.check().ok)) latest = hour;
    for (const window of windows.keys())
      if (window < latest - 1) windows.delete(window);
    const budgets = windows.get(latest) ?? new Map<string, MemoryBudget>();
    windows.set(latest, budgets);
    const budget =
      budgets.get(key) ??
      createMemoryBudget({
        capacity: perHour[key] ?? 0,
        resetAtMs: (latest + 1) * WINDOW_MS,
        clock,
        trust,
      });
    budgets.set(key, budget);
    return { slot: `${latest} ${key}`, budget };
  }

  function held(slot: string): MemoryBudget | undefined {
    const at = slot.indexOf(" ");
    return windows.get(Number(slot.slice(0, at)))?.get(slot.slice(at + 1));
  }

  return {
    async reserve(request, signal) {
      const { slot, budget } = current(request.key);
      const reserved = await budget.reserve(request, signal);
      return reserved.ok
        ? {
            ok: true,
            value: { ...reserved.value, id: `${slot} ${reserved.value.id}` },
          }
        : reserved;
    },
    async settle(reservationId, settlement, signal) {
      const at = reservationId.lastIndexOf(" ");
      const budget = held(reservationId.slice(0, at));
      return budget
        ? await budget.settle(reservationId.slice(at + 1), settlement, signal)
        : failed("reservation-unknown");
    },
    async settleRequest(request, settlement, signal) {
      let answer: Outcome<
        { firstSettlement: boolean },
        "reservation-unknown" | "budget-exhausted" | "budget-unavailable"
      > = failed("reservation-unknown");
      for (const budgets of [...windows.values()].reverse()) {
        const budget = budgets.get(request.key);
        if (!budget) continue;
        answer = await budget.settleRequest(request, settlement, signal);
        if (answer.ok) return answer;
      }
      return answer;
    },
  };
}
