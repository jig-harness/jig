// Scope: the upkeep of a running Hub's measurements. Every ten minutes it stores
// the totals of the days and months that have ended, and then removes what has
// had its time. One loop serves all partitions in turn, and a stop ends it
// between two steps.
import { createTimeTrust, type HubClock } from "../core/clock.ts";
import { faultKind } from "../intake/defect.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

export interface UpkeepOptions {
  readonly clock: HubClock;
  readonly storage: Pick<
    RecoveredHubStorage,
    "measuredPartitions" | "maintainMeasurements"
  >;
  /** Told the closed code of a refusal, or the kind of error that was thrown. */
  readonly onDefect: (cause: string) => void;
}

const PASS_MS = 600_000;
/** A Hub that was away for long catches up over several passes. */
const PASS_STEPS = 500;
/** A clock that jumps may end evidence too early, so a pass waits until it has
 * moved evenly for a while. So does the first one, because a clock is often set
 * right after a machine starts. */
const TIME_TRUST = { acceptedSkewMs: 5_000, settleMs: 60_000 };

export function startMeasurementUpkeep({
  clock,
  storage,
  onDefect,
}: UpkeepOptions): AsyncDisposable {
  const stopping = new AbortController();
  const { signal } = stopping;
  const trust = createTimeTrust(clock, TIME_TRUST);

  async function settle(partition: string): Promise<void> {
    for (let step = 0; step < PASS_STEPS && !signal.aborted; step += 1) {
      const outcome = await storage.maintainMeasurements(partition);
      if (!outcome.ok) onDefect(outcome.code);
      if (!outcome.ok || !outcome.changed) return;
    }
  }

  async function guarded(step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      onDefect(faultKind(error));
    }
  }

  async function pass(): Promise<void> {
    if (!trust.check().ok) return;
    for (const partition of storage.measuredPartitions())
      await guarded(() => settle(partition));
  }

  async function run(): Promise<void> {
    await clock.sleep(TIME_TRUST.settleMs, signal);
    while (!signal.aborted) {
      await guarded(pass);
      await clock.sleep(PASS_MS, signal);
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
