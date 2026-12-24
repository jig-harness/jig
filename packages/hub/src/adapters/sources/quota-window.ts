// Scope: the wait after a source refused a request because its quota is spent.
// One refusal holds back every later request with the same credential, until
// the time the source names or, without one, for a wait that doubles.
import type { HubClock } from "../../core/clock.ts";
import type { SendResult } from "../../core/governed-call.ts";

/** No source's quota window is longer, so a later end is not believed. */
const WINDOW_MS = 3_600_000;
const FIRST_WAIT_MS = 2_000;
const MAX_WAIT_MS = 60_000;

export interface QuotaWindow {
  /** When requests may go out again. Undefined while they may. */
  readonly resetAtMs: () => number | undefined;
  /** The wait after a refusal that names no end. */
  readonly backoffMs: () => number;
  /** Send unless the quota is known to be spent, and learn from the answer. */
  send<Value>(
    ask: () => Promise<SendResult<Value>>,
  ): Promise<SendResult<Value>>;
}

export function createQuotaWindow(clock: HubClock): QuotaWindow {
  let endsAtMs = 0;
  let backoffMs = FIRST_WAIT_MS;
  const resetAtMs = () =>
    endsAtMs > 0 && endsAtMs > clock.wallMs() ? endsAtMs : undefined;
  return {
    resetAtMs,
    backoffMs: () => backoffMs,
    async send(ask) {
      const reset = resetAtMs();
      if (reset !== undefined)
        return { kind: "refused", code: "quota-wait", resetAtMs: reset };
      const answer = await ask();
      if (answer.kind === "success") backoffMs = FIRST_WAIT_MS;
      if (answer.kind !== "refused" || answer.code !== "quota-wait")
        return answer;
      const now = clock.wallMs();
      const named = answer.resetAtMs ?? 0;
      const next = named > now ? named : now + backoffMs;
      // Readers that were under way together met one refusal, not several.
      if (resetAtMs() === undefined)
        backoffMs = Math.min(backoffMs * 2, MAX_WAIT_MS);
      endsAtMs = Math.max(endsAtMs, Math.min(next, now + WINDOW_MS));
      return { ...answer, resetAtMs: endsAtMs };
    },
  };
}
