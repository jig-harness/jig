// Scope: the scripted clock tests drive instead of real time. Wall and elapsed time step
// independently (a wall step models a correction; `advance` moves both, as time does),
// a sleep ends only when a test advances far enough or its signal aborts, and the
// random draws come from a scripted sequence. No timer, no real wait.
import type { HubClock } from "../clock.ts";

export interface ScriptedClock extends HubClock {
  /** Move wall time alone, as a clock correction does. */
  stepWall(deltaMs: number): void;
  /** Let `ms` pass on both clocks, waking each sleep at its own moment and letting woken code run. */
  advance(ms: number): Promise<void>;
  /** Queue the next draws of `sample`. */
  queueSamples(...values: number[]): void;
  /** How many draws `sample` has served. */
  samplesTaken(): number;
  /** Sleeps still waiting, with their listeners. */
  pendingSleeps(): number;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

export function createScriptedClock(
  options: { wallMs?: number; monotonicMs?: number } = {},
): ScriptedClock {
  let wall = options.wallMs ?? 1_765_900_000_000;
  let mono = options.monotonicMs ?? 1_000;
  let drawn = 0;
  const samples: number[] = [];
  const sleepers = new Set<{
    wakeAt: number;
    wake: (end: "elapsed") => void;
  }>();
  return {
    wallMs: () => wall,
    monotonicMs: () => mono,
    sample() {
      drawn += 1;
      return samples.shift() ?? 0.5;
    },
    sleep(ms, signal) {
      if (signal?.aborted) return Promise.resolve("aborted");
      return new Promise((resolve) => {
        const sleeper = {
          wakeAt: mono + Math.max(0, ms),
          wake: (end: "elapsed") => {
            signal?.removeEventListener("abort", onAbort);
            sleepers.delete(sleeper);
            resolve(end);
          },
        };
        const onAbort = () => {
          sleepers.delete(sleeper);
          resolve("aborted");
        };
        sleepers.add(sleeper);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    stepWall(deltaMs) {
      wall += deltaMs;
    },
    queueSamples(...values) {
      samples.push(...values);
    },
    samplesTaken: () => drawn,
    pendingSleeps: () => sleepers.size,
    async advance(ms) {
      const target = mono + ms;
      for (;;) {
        const due = [...sleepers]
          .filter((sleeper) => sleeper.wakeAt <= target)
          .sort((a, b) => a.wakeAt - b.wakeAt)[0];
        if (due === undefined) break;
        wall += Math.max(0, due.wakeAt - mono);
        mono = Math.max(mono, due.wakeAt);
        due.wake("elapsed");
        await settle();
      }
      wall += target - mono;
      mono = target;
      await settle();
    },
  };
}
