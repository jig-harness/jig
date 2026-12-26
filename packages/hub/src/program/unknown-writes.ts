// Scope: looking again, while the Hub runs, at every write that waits for a
// person because nobody saw its outcome. GitHub may show it now: it was slow,
// it could not be asked before, or the write waited since an earlier release.
// Each write is looked at less often the longer it waits.
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import type { HubClock } from "../core/clock.ts";
import type { BoundedLogger } from "../core/logger.ts";
import type { UnknownWrites } from "../effects/unknown-writes.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

const PASS_MS = 60_000;
const FIRST_WAIT_MS = 120_000;
const LONGEST_WAIT_MS = 3_600_000;
const LOOK_MS = 10_000;
/** The most writes one pass asks GitHub about. */
const PASS_LOOKS = 10;

export interface UnknownWritesLoopOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "escalatedEffects" | "forgetSettledTexts"
  >;
  readonly writes: Pick<UnknownWrites, "again">;
  readonly clock: Pick<HubClock, "sleep" | "monotonicMs">;
  readonly onFound: (reservationId: string) => void;
  readonly onDefect: () => void;
}

/** Log each write that a later look found, and each pass that failed. */
export const logUnknownWrites = (
  logger: Pick<BoundedLogger, "log">,
): Pick<UnknownWritesLoopOptions, "onFound" | "onDefect"> => ({
  onFound: (reservationId) =>
    logger.log({
      level: "info",
      event: "hub.unknown-write-found",
      fields: { reservationId },
    }),
  onDefect: () =>
    logger.log({
      level: "error",
      event: "hub.defect",
      fields: { phase: "unknown-writes" },
    }),
});

/** Look until the program stops. */
export function startUnknownWrites({
  storage,
  writes,
  clock,
  onFound,
  onDefect,
}: UnknownWritesLoopOptions): AsyncDisposable {
  const stopping = new AbortController();
  const { signal } = stopping;
  const waits = new Map<string, { atMs: number; waitMs: number }>();

  async function pass(): Promise<void> {
    const waiting = storage.escalatedEffects();
    const open = new Set(waiting);
    for (const id of waits.keys()) if (!open.has(id)) waits.delete(id);
    const nowMs = clock.monotonicMs();
    const dueAt = (id: string) => waits.get(id)?.atMs ?? 0;
    // Who waits longest for a look comes first, so that none is passed over.
    const due = waiting
      .filter((id) => dueAt(id) <= nowMs)
      .toSorted((a, b) => dueAt(a) - dueAt(b))
      .slice(0, PASS_LOOKS);
    for (const id of due) {
      if (signal.aborted) return;
      const waitMs = waits.get(id)?.waitMs ?? FIRST_WAIT_MS;
      waits.set(id, {
        atMs: nowMs + waitMs,
        waitMs: Math.min(waitMs * 2, LONGEST_WAIT_MS),
      });
      if (await writes.again(id, { withinMs: LOOK_MS, signal })) onFound(id);
    }
  }

  async function run(): Promise<void> {
    while (!signal.aborted) {
      try {
        await observeLoopPass("unknown-writes", pass);
      } catch {
        if (!signal.aborted) onDefect();
      }
      try {
        // Nobody has to compare a text any more once its write is settled. A
        // failure here keeps no write from its look, and no look from this.
        if (!signal.aborted) await storage.forgetSettledTexts();
      } catch {
        if (!signal.aborted) onDefect();
      }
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
