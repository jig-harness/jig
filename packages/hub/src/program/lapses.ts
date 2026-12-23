import { observeLoopPass } from "../adapters/loop-stalls.ts";
// Scope: ending, every half minute, the attempts whose host went away, so that
// another host may take their work (storage/lapse.ts decides which). Each one
// ended is told, so the journal says which host left which work.
import type { HubClock } from "../core/clock.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { LapsedAttempt } from "../storage/lapse.ts";

/** How often the Hub looks for attempts whose lease ran out. */
const LOOK_MS = 30_000;
/** How long after its start the Hub first looks. While it was away no lease
 * could be renewed and no result handed in. A host asks again at least every
 * five minutes, so finished work arrives before its attempt can lapse. */
const START_MS = 360_000;

export interface LapseOptions {
  readonly storage: Pick<RecoveredHubStorage, "lapseAttempts">;
  readonly clock: Pick<HubClock, "sleep">;
  readonly onLapse: (lapsed: LapsedAttempt) => void;
  readonly onDefect: () => void;
}

/** Look until the program stops. */
export function startLapses(options: LapseOptions): AsyncDisposable {
  const { storage, clock, onLapse, onDefect } = options;
  const stopping = new AbortController();
  const { signal } = stopping;

  async function run(): Promise<void> {
    await clock.sleep(START_MS, signal);
    while (!signal.aborted) {
      try {
        const ended = await observeLoopPass("lapses", storage.lapseAttempts);
        if (ended.ok) ended.value.forEach(onLapse);
        else onDefect();
      } catch {
        onDefect();
      }
      await clock.sleep(LOOK_MS, signal);
    }
  }

  const running = run();
  return {
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
