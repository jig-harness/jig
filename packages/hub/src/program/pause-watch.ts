// Scope: the way out of a pause. A write that failed after the recovery log may
// have had its decision pauses the Hub, because its database may lack it. Only
// a start settles that. This proves that one would succeed, and then ends the
// Hub for its service manager to start it. Until then nothing is decided.
import type { HubClock } from "../core/clock.ts";
import type { PauseReport } from "../server/types.ts";
import type { WriterPause } from "../storage/writer-pause.ts";
import type { Logger } from "./recovery-connection.ts";
import { type Code, primary, problemOf, Refusal } from "./failure.ts";
import { FAILURE_CODES, failureFields } from "./failure-fields.ts";

export interface PauseWatchOptions {
  readonly clock: HubClock;
  /** The monotonic reading when this start began. */
  readonly startedAtMs: number;
  readonly whenPaused: Promise<WriterPause>;
  /** Settles once a start is sure to go on from what the disks hold now. */
  readonly proveStart: () => Promise<void>;
  /** Told of a new report, and of what the last try met. */
  readonly onReport: (report: PauseReport, problem?: string) => void;
  readonly end: (reason: Refusal) => void;
}

/** The fields of the event `hub.recovery-pause`. */
export const PAUSE_EVENT = {
  sinceMs: "finite",
  code: { codes: [...FAILURE_CODES] },
  needs: { codes: ["nothing", "room", "restart"] },
  problem: "identifier",
} as const;

export const reportPause =
  (logger: Logger): PauseWatchOptions["onReport"] =>
  ({ sinceMs, cause, needs }, problem) =>
    logger.log({
      level: "error",
      event: "hub.recovery-pause",
      fields: {
        sinceMs,
        code: cause,
        needs,
        ...(problem === undefined ? {} : { problem }),
      },
    });

/** Between two tries. The last one repeats. */
const WAITS_MS = [1_000, 5_000, 15_000, 60_000, 300_000] as const;

/** A service manager gives up on a program that ends too often, and a Hub that
 * is down is worse than one that is paused. A limit of three starts an hour is
 * never reached by runs of this length. */
export const LEAST_RUN_MS = 20 * 60_000;

/** Far longer than a start takes. A proof that hangs longer never ends. A disk
 * that never answers one call holds the whole Hub, this bound included, as in
 * every other storage call; then the service manager's stop limit ends it. */
export const LONGEST_PROOF_MS = 15 * 60_000;

/** The pauses that a failed write or an answer that was lost explains. In any
 * other, two Hubs or a changed file are involved, and a person must look. */
const SETTLES: ReadonlySet<string> = new Set(["storage-error", "unavailable"]);

/** What a later try can find changed. Every other refusal is the verdict that
 * database and log do not fit. */
const PASSES: ReadonlySet<Code> = new Set<Code>([
  "recovery-unavailable",
  "storage-unavailable",
  "hub-busy",
  "log-busy",
  "log-full",
  "log-unavailable",
]);

/** How SQLite, the kernel and PostgreSQL say that a disk is full. */
const FULL: ReadonlySet<string> = new Set([
  "log-full",
  "SQLITE_FULL",
  "ENOSPC",
  "EDQUOT",
  "53100",
]);

/** Nobody knows whether a failure that no check explains can pass, so a person
 * must look at it. */
function needsAfter(error: unknown): PauseReport["needs"] {
  const refused = primary(error);
  const known = refused instanceof Refusal;
  if (known && !PASSES.has(refused.code)) return "restart";
  if ((known && FULL.has(refused.code)) || FULL.has(problemOf(refused)))
    return "room";
  return known ? "nothing" : "restart";
}

export function watchPause({
  clock,
  startedAtMs,
  whenPaused,
  proveStart,
  onReport,
  end,
}: PauseWatchOptions): AsyncDisposable & {
  /** Undefined while the Hub decides. */
  readonly report: () => PauseReport | undefined;
} {
  const stopping = new AbortController();
  const { signal } = stopping;
  let report: PauseReport | undefined;
  let met: string | undefined;

  function tell(next: PauseReport, problem?: string) {
    const known = report?.needs === next.needs && met === problem;
    report = next;
    met = problem;
    if (!known) onReport(next, problem);
  }

  /** Try once. A stop does not wait for it, and neither does the pause for one
   * that hangs. */
  async function tryStart(): Promise<{
    needs: PauseReport["needs"] | "end";
    problem?: string;
  }> {
    const over = new AbortController();
    try {
      return await Promise.race([
        proveStart().then(() => ({ needs: "end" as const })),
        clock
          .sleep(LONGEST_PROOF_MS, AbortSignal.any([signal, over.signal]))
          .then(() => ({
            needs: "restart" as const,
            problem: "proof-timeout",
          })),
      ]);
    } catch (error) {
      return { needs: needsAfter(error), problem: problemOf(primary(error)) };
    } finally {
      over.abort();
    }
  }

  async function settle({ sinceMs, reason }: WriterPause) {
    const cause = failureFields(reason).code;
    if (!SETTLES.has(cause)) return tell({ sinceMs, cause, needs: "restart" });
    tell({ sinceMs, cause, needs: "nothing" });
    const runMs = clock.monotonicMs() - startedAtMs;
    let waitMs: number = Math.max(WAITS_MS[0], LEAST_RUN_MS - runMs);
    for (let tried = 1; ; tried += 1) {
      await clock.sleep(waitMs, signal);
      if (signal.aborted) return;
      const { needs, problem } = await tryStart();
      if (signal.aborted) return;
      if (needs === "end") return end(Refusal.pauseOver());
      tell({ sinceMs, cause, needs }, problem);
      if (needs === "restart") return;
      waitMs = WAITS_MS[Math.min(tried, WAITS_MS.length - 1)] ?? waitMs;
    }
  }

  const stopped = Promise.withResolvers<void>();
  signal.addEventListener("abort", () => stopped.resolve(), { once: true });
  const running = Promise.race([whenPaused, stopped.promise]).then((pause) =>
    pause && !signal.aborted ? settle(pause) : undefined,
  );
  return {
    report: () => report,
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
