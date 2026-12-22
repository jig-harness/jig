import { setTimeout as wait } from "node:timers/promises";

/** One cancellable timeout handle created by a {@link PollClock}. */
export interface PollTimeout {
  readonly signal: AbortSignal;
  clear(): void;
}

/**
 * The clock a polling run uses for timestamps, read pacing, and deadlines.
 * Production callers omit it and receive {@link systemPollClock}; tests whose
 * subject is not real elapsed time pass a controlled clock instead.
 */
export interface PollClock {
  wallMs(): number;
  monotonicMs(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
  timeout(ms: number): PollTimeout;
}

export const systemPollClock: PollClock = {
  wallMs: () => Temporal.Now.instant().epochMilliseconds,
  monotonicMs: () => performance.now(),
  wait: (ms, signal) => wait(ms, undefined, { signal }),
  timeout(ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    return {
      signal: controller.signal,
      clear: () => clearTimeout(timer),
    };
  },
};
