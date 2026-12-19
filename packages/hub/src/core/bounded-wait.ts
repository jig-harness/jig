// Scope: one awaited hub operation bounded by its deadline and the caller's
// cancellation (design/hub-resilience.md, "What time a decision uses"). The
// operation receives a signal that aborts when either ends, and the race returns
// when the deadline or cancellation does, so a dependency that ignores its signal
// still cannot hold a call or a reservation forever. Each sleep lasts at most
// `WALL_RECHECK_MS`, so a wall-clock step ends the wait on the next wake.
import { type Deadline, type HubClock, WALL_RECHECK_MS } from "./clock.ts";

export type Bound<Value> =
  | { readonly kind: "done"; readonly value: Value }
  | { readonly kind: "threw" }
  | {
      readonly kind: "cancelled";
      /** The work promise, for a reservation that may still be settling. */
      readonly late: Promise<Bound<Value>>;
    }
  | {
      readonly kind: "deadline";
      /** The work promise, for a reservation that may still be settling. */
      readonly late: Promise<Bound<Value>>;
    };

/** Whether a bounded operation has already ended, and why. */
function endedKind(
  deadline: Deadline,
  stopped: () => boolean,
): "cancelled" | "deadline" | null {
  if (stopped() || deadline.aborted()) return "cancelled";
  if (deadline.expired()) return "deadline";
  return null;
}

/** Wait for the deadline or cancellation to end a bounded operation, rechecking on each wake. */
async function waitForEnd(
  clock: HubClock,
  deadline: Deadline,
  signal: AbortSignal,
  stopped: () => boolean,
): Promise<"cancelled" | "deadline"> {
  for (;;) {
    const ended = endedKind(deadline, stopped);
    if (ended !== null) return ended;
    const remaining = deadline.remainingMs();
    if (remaining <= 0) return "deadline";
    const woke = await clock.sleep(
      Math.min(remaining, WALL_RECHECK_MS),
      signal,
    );
    if (woke === "aborted") return endedKind(deadline, stopped) ?? "deadline";
  }
}

/**
 * Run one awaited operation within the deadline and the caller's cancellation.
 * The operation receives a signal that aborts when either ends, and the race
 * returns when the deadline or cancellation does, so a dependency that ignores
 * its signal still cannot hold the call or a reservation forever. Each sleep
 * lasts at most `WALL_RECHECK_MS`, so a wall-clock step ends the wait on the
 * next wake. An already-ended deadline invokes nothing unless the caller asks
 * for a cleanup turn, which still checks the clocks at every decision.
 */
export async function bounded<Value>(
  clock: HubClock,
  deadline: Deadline,
  work: (signal: AbortSignal) => Promise<Value>,
  options: { readonly invokeExpired?: boolean } = {},
): Promise<Bound<Value>> {
  if (options.invokeExpired !== true) {
    if (deadline.aborted())
      return { kind: "cancelled", late: Promise.resolve({ kind: "threw" }) };
    if (deadline.expired())
      return { kind: "deadline", late: Promise.resolve({ kind: "threw" }) };
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (deadline.signal?.aborted === true) controller.abort();
  else deadline.signal?.addEventListener("abort", onAbort, { once: true });
  let stopped = false;
  const outcome = (async (): Promise<Bound<Value>> => {
    try {
      return { kind: "done", value: await work(controller.signal) };
    } catch {
      return { kind: "threw" };
    }
  })();
  // A cleanup turn after an ended deadline still lets an immediately settling
  // operation answer before expiry wins.
  if (options.invokeExpired === true && deadline.expired())
    await Promise.resolve();
  const interrupt = waitForEnd(
    clock,
    deadline,
    controller.signal,
    () => stopped,
  );
  const result = await Promise.race([
    outcome,
    interrupt.then((kind): Bound<Value> => ({ kind, late: outcome })),
  ]);
  stopped = true;
  deadline.signal?.removeEventListener("abort", onAbort);
  controller.abort();
  return result;
}
