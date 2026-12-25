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

function needsAfter(error: unknown): PauseReport["needs"] {
  const refused = primary(error);
  if (!(refused instanceof Refusal)) return "nothing";
  if (!PASSES.has(refused.code)) return "restart";
  return FULL.has(refused.code) || FULL.has(problemOf(refused))
    ? "room"
    : "nothing";
}

export function watchPause({
  clock,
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
  const beganMs = clock.monotonicMs();
  let report: PauseReport | undefined;
  let met: string | undefined;

  function tell(next: PauseReport, problem?: string) {
    const known = report?.needs === next.needs && met === problem;
    report = next;
    met = problem;
    if (!known) onReport(next, problem);
  }

  async function settle({ sinceMs, reason }: WriterPause) {
    const cause = failureFields(reason).code;
    const settles = SETTLES.has(cause);
    tell({ sinceMs, cause, needs: settles ? "nothing" : "restart" });
    const runMs = clock.monotonicMs() - beganMs;
    let waitMs: number = Math.max(WAITS_MS[0], LEAST_RUN_MS - runMs);
    for (let tried = 1; settles && !signal.aborted; tried += 1) {
      if ((await clock.sleep(waitMs, signal)) === "aborted") return;
      try {
        await proveStart();
        if (!signal.aborted) end(Refusal.pauseOver());
        return;
      } catch (error) {
        const needs = needsAfter(error);
        tell({ sinceMs, cause, needs }, problemOf(primary(error)));
        if (needs === "restart") return;
      }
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
