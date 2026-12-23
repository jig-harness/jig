// Scope: the upkeep of a running Hub's measurements. Every ten minutes it stores
// the totals of the days and months that have ended, and then removes what has
// had its time. One loop serves all partitions in turn, and a stop ends it
// between two steps.
import { setImmediate } from "node:timers/promises";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import { createTimeTrust, type HubClock } from "../core/clock.ts";
import { faultKind } from "../intake/defect.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

export interface UpkeepOptions {
  readonly clock: HubClock;
  readonly storage: Pick<
    RecoveredHubStorage,
    "measuredPartitions" | "maintainMeasurements"
  >;
  readonly onDefect: (defect: UpkeepDefect) => void;
}

export interface UpkeepDefect {
  /** The partition whose step failed. None is named when a whole pass did. */
  readonly partition?: string;
  /** The closed code of a refusal, or the kind of error that was thrown. */
  readonly cause: string;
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

  let skipped = 0;

  async function settle(partition: string): Promise<void> {
    for (let step = 0; step < PASS_STEPS && !signal.aborted; step += 1) {
      // A settled decision may leave the next one immediately ready.
      await setImmediate();
      if (signal.aborted) return;
      const outcome = await storage.maintainMeasurements(partition);
      if (!outcome.ok) onDefect({ partition, cause: outcome.code });
      if (!outcome.ok || (!outcome.changed && !("more" in outcome))) return;
    }
  }

  async function guarded(
    step: () => Promise<void>,
    partition?: string,
  ): Promise<void> {
    try {
      await step();
    } catch (error) {
      const cause = faultKind(error);
      onDefect(partition === undefined ? { cause } : { partition, cause });
    }
  }

  /** One skipped pass is what a clock that was just set costs. From the second
   * in a row on, somebody has to know that nothing is stored or trimmed. */
  function skip() {
    skipped += 1;
    if (skipped > 1) onDefect({ cause: "time-untrusted" });
  }

  async function pass(): Promise<void> {
    if (!trust.check().ok) return skip();
    skipped = 0;
    for (const partition of storage.measuredPartitions())
      await guarded(() => settle(partition), partition);
  }

  async function run(): Promise<void> {
    await clock.sleep(TIME_TRUST.settleMs, signal);
    while (!signal.aborted) {
      await observeLoopPass("measurement-upkeep", () => guarded(pass));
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
