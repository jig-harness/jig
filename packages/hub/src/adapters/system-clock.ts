// Scope: the process adapter of the hub's clock port (design/hub-resilience.md, "What
// time a decision uses"). Wall time is Temporal's instant (ADR-0018), elapsed time is
// the platform's monotonic timer and waits are platform timers that clear themselves.
import type { HubClock } from "../core/clock.ts";

export function createSystemClock(): HubClock {
  return {
    wallMs: () => Temporal.Now.instant().epochMilliseconds,
    monotonicMs: () => performance.now(),
    sleep(ms, signal) {
      if (signal?.aborted) return Promise.resolve("aborted");
      return new Promise((resolve) => {
        // Removed on both outcomes: `{ once: true }` alone removes a listener only
        // when the event fires, so every ordinary wait on a long-lived signal would
        // leave one behind.
        const onAbort = () => {
          clearTimeout(timer);
          resolve("aborted");
        };
        const timer = setTimeout(
          () => {
            signal?.removeEventListener("abort", onAbort);
            resolve("elapsed");
          },
          Math.max(0, ms),
        );
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    // A delay's jitter is not a credential: lease identities and tokens draw from a secure source elsewhere.
    sample: () => Math.random(),
  };
}
