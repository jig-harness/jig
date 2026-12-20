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
      const duration = Number.isNaN(ms) || ms <= 0 ? 0 : ms;
      const startedAt = performance.now();
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Removed on both outcomes: `{ once: true }` alone removes a listener only
        // when the event fires, so every ordinary wait on a long-lived signal would
        // leave one behind.
        const onAbort = () => {
          if (timer !== undefined) clearTimeout(timer);
          resolve("aborted");
        };
        const schedule = (remaining: number) => {
          const slice = Math.min(remaining, MAX_SLEEP_MS);
          timer = setTimeout(() => {
            timer = undefined;
            if (signal?.aborted) {
              resolve("aborted");
              return;
            }
            if (remaining <= MAX_SLEEP_MS) {
              signal?.removeEventListener("abort", onAbort);
              resolve("elapsed");
              return;
            }
            const left =
              duration === Number.POSITIVE_INFINITY
                ? Number.POSITIVE_INFINITY
                : duration - (performance.now() - startedAt);
            if (left <= 0) {
              signal?.removeEventListener("abort", onAbort);
              resolve("elapsed");
              return;
            }
            schedule(left);
          }, slice);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        schedule(duration);
      });
    },
    // A delay's jitter is not a credential: lease identities and tokens draw from a secure source elsewhere.
    sample: () => Math.random(),
  };
}
