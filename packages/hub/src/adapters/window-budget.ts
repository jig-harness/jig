// Scope: the outbound budget of a running Hub: every key has its own number
// of requests for each hour of the Hub clock. The process spends them from
// memory, out of blocks that a store granted and recorded first. A block stays
// charged when the process ends before it is spent, so the sends of an hour
// never exceed its number, whatever was lost with the process.
import type { HubClock, TimeTrust } from "../core/clock.ts";
import {
  type AttemptRequest,
  BUDGET_WINDOW_MS as WINDOW_MS,
  type BudgetRefusal,
  type BudgetRefusalCode,
  FAR_AHEAD_MS,
  type OutboundBudget,
  type Reservation,
} from "../core/outbound-budget.ts";
import { failed, type Outcome } from "../core/outcome.ts";
import { createMemoryBudget, type MemoryBudget } from "./memory-budget.ts";

/** The most grants one key takes in an hour, unless it was restarted. */
const BLOCKS_PER_HOUR = 20;

/** How many requests one grant covers: a twentieth of the hour's number, or
 * one request when the number is small. A restart wastes at most this many. */
export function blockOf(perHour: number): number {
  return Math.max(1, Math.ceil(perHour / BLOCKS_PER_HOUR));
}

export type BlockAnswer =
  | { readonly kind: "granted"; readonly units: number }
  | { readonly kind: "spent" }
  /** The next hour was already opened, before the clock went back. */
  | { readonly kind: "ahead"; readonly windowStartAtMs: number };

/** Grant more of an hour's requests to this process, durably. Undefined when
 * the store could not answer. */
export type GrantBlock = (
  request: {
    readonly key: string;
    readonly windowStartAtMs: number;
    readonly limit: number;
    readonly atLeast: number;
    readonly block: number;
  },
  signal: AbortSignal | undefined,
) => Promise<BlockAnswer | undefined>;

export interface BudgetWait {
  readonly source: string;
  readonly retryAtMs: number;
}

export interface WindowBudgetOptions {
  readonly clock: HubClock;
  readonly trust: TimeTrust;
  /** The requests each key may send in one hour. A key left out has none. */
  readonly perHour: Readonly<Record<string, number>>;
  /** Where the blocks come from. Without it the whole hour is granted at once
   * and forgotten with the process. */
  readonly grant?: GrantBlock;
  readonly onExhausted?: (wait: BudgetWait) => void;
}

/** One key's requests in one hour. */
interface Window {
  readonly slot: string;
  readonly startAtMs: number;
  /** What this process may send: every block it was granted. */
  granted: number;
  readonly budget: MemoryBudget;
}

type Reserved = Outcome<Reservation, BudgetRefusalCode, BudgetRefusal>;

export function createWindowBudget({
  clock,
  trust,
  perHour,
  grant,
  onExhausted,
}: WindowBudgetOptions): OutboundBudget {
  /** The current hour and the one before it, whose requests may still settle. */
  const windows = new Map<number, Map<string, Window>>();
  /** The last caller of each key that waits for a block. */
  const turns = new Map<string, Promise<unknown>>();
  let latest = 0;

  const limitOf = (key: string) => perHour[key] ?? 0;

  function open(key: string): Window {
    const window: Window = {
      slot: `${latest} ${key}`,
      startAtMs: latest * WINDOW_MS,
      granted: grant ? 0 : limitOf(key),
      // Reads the grants at every reservation. It is given no reset of its own,
      // because a new hour has a new budget.
      budget: createMemoryBudget({
        get capacity() {
          return window.granted;
        },
      }),
    };
    return window;
  }

  function current(key: string): Window {
    const hour = Math.floor(clock.wallMs() / WINDOW_MS);
    // A clock that steps back must not open an hour again, and one that steps
    // ahead opens none until its time can be trusted. Nor does one that comes
    // back from far ahead, whose hours must not close this one.
    const moved = hour > latest || (latest - hour) * WINDOW_MS >= FAR_AHEAD_MS;
    if (latest === 0 || (moved && trust.check().ok)) latest = hour;
    for (const window of windows.keys())
      if (Math.abs(window - latest) > 1) windows.delete(window);
    const keys = windows.get(latest) ?? new Map<string, Window>();
    windows.set(latest, keys);
    const window = keys.get(key) ?? open(key);
    keys.set(key, window);
    return window;
  }

  function held(slot: string): MemoryBudget | undefined {
    const at = slot.indexOf(" ");
    return windows.get(Number(slot.slice(0, at)))?.get(slot.slice(at + 1))
      ?.budget;
  }

  const refused = (code: BudgetRefusalCode, resetAtMs: number) =>
    failed(code, { resetAtMs });

  /** Reserve from what this process was granted, without waiting. */
  async function spend(
    { slot, startAtMs, budget }: Window,
    request: AttemptRequest,
    signal: AbortSignal | undefined,
  ): Promise<Reserved> {
    const reserved = await budget.reserve(request, signal);
    return reserved.ok
      ? {
          ok: true,
          value: {
            ...reserved.value,
            id: `${slot} ${reserved.value.id}`,
            canSend: () =>
              Math.floor(clock.wallMs() / WINDOW_MS) * WINDOW_MS === startAtMs,
          },
        }
      : refused(reserved.failure.code, startAtMs + WINDOW_MS);
  }

  /** How much more than its free requests a window needs for this one. */
  function missing({ granted, budget }: Window, { cost }: AttemptRequest) {
    return Number.isSafeInteger(cost) && cost > 0
      ? cost - (granted - budget.charged())
      : 0;
  }

  /** Take blocks until one covers the request. The hour is read again after
   * each wait, so a block is spent only in the hour it was granted for. */
  async function takeBlock(
    take: GrantBlock,
    request: AttemptRequest,
    signal: AbortSignal | undefined,
  ): Promise<Reserved> {
    const { key } = request;
    const limit = limitOf(key);
    for (;;) {
      const window = current(key);
      const { startAtMs } = window;
      const resetAtMs = startAtMs + WINDOW_MS;
      if (signal?.aborted) return refused("budget-unavailable", resetAtMs);
      const atLeast = missing(window, request);
      if (atLeast <= 0) return spend(window, request, signal);
      const answer = await take(
        {
          key,
          windowStartAtMs: startAtMs,
          limit,
          atLeast,
          block: blockOf(limit),
        },
        signal,
      );
      if (answer === undefined) return refused("budget-unavailable", resetAtMs);
      if (answer.kind === "spent")
        return refused("budget-exhausted", resetAtMs);
      if (answer.kind === "ahead")
        return refused("budget-exhausted", answer.windowStartAtMs);
      window.granted += answer.units;
    }
  }

  function reserve(
    request: AttemptRequest,
    signal: AbortSignal | undefined,
  ): Promise<Reserved> {
    const window = current(request.key);
    if (!grant || missing(window, request) <= 0)
      return spend(window, request, signal);
    // One caller of a key takes a block at a time, so callers that come
    // together share it.
    const turn = (turns.get(request.key) ?? Promise.resolve()).then(() =>
      takeBlock(grant, request, signal),
    );
    turns.set(
      request.key,
      turn.catch(() => undefined),
    );
    return turn;
  }

  const reported = new Map<string, number>();
  return {
    async reserve(request, signal) {
      const result = await reserve(request, signal);
      if (result.ok || result.failure.code !== "budget-exhausted")
        return result;
      const { resetAtMs } = result.failure;
      const { key: source } = request;
      if (
        onExhausted &&
        resetAtMs !== null &&
        reported.get(source) !== resetAtMs
      ) {
        reported.set(source, resetAtMs);
        onExhausted({ source, retryAtMs: resetAtMs });
      }
      return result;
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
      for (const keys of [...windows.values()].reverse()) {
        const budget = keys.get(request.key)?.budget;
        if (!budget) continue;
        answer = await budget.settleRequest(request, settlement, signal);
        if (answer.ok) return answer;
      }
      return answer;
    },
  };
}
