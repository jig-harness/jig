// Scope: the process adapter of the hub's clock port (design/hub-resilience.md, "What
// time a decision uses"). Wall time is Temporal's instant (ADR-0018), elapsed time is
// the platform's monotonic timer and waits are platform timers that clear themselves.
import { type HubClock, MAX_SLEEP_MS } from "../core/clock.ts";

export function createSystemClock(): HubClock {
  return {
    wallMs: () => Temporal.Now.instant().epochMilliseconds,
    monotonicMs: () => performance.now(),
    sleep(ms, signal) {
      if (signal?.aborted) return Promise.resolve("aborted");
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        // Removed on both outcomes: `{ once: true }` alone removes a listener only
        // when the event fires, so every ordinary wait on a long-lived signal would
        // leave one behind.
        const onAbort = () => {
          clearTimeout(timer);
          resolve("aborted");
        };
        // A longer delay overflows the platform timer and fires at once: split it.
        const schedule = (remaining: number) => {
          const slice = Math.min(remaining, MAX_SLEEP_MS);
          timer = setTimeout(() => {
            if (remaining > slice) return schedule(remaining - slice);
            signal?.removeEventListener("abort", onAbort);
            resolve("elapsed");
          }, slice);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        schedule(Math.max(0, ms));
      });
    },
    // A delay's jitter is not a credential: lease identities and tokens draw from a secure source elsewhere.
    sample: () => Math.random(),
  };
}
