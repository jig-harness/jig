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
  /** Settles once a start is sure to go on from what the disks hold now. After a
   * look that left the recovery log in doubt, it writes nothing until the log
   * was read whole. */
  readonly proveStart: (isLogInDoubt: boolean) => Promise<void>;
  /** Told of a new report, and in one word of what the last try met. */
  readonly onReport: (report: PauseReport, problem?: string) => void;
  readonly end: (reason: Refusal) => void;
}

/** What a later try can find changed. Every other refusal is the verdict that
 * database and log do not fit. */
const PASSES = [
  "recovery-unavailable",
  "storage-unavailable",
  "hub-busy",
  "log-busy",
  "log-full",
  "log-unavailable",
] as const satisfies readonly Code[];

const passes: ReadonlySet<Code> = new Set<Code>(PASSES);

/** The verdicts on a log and its copy that one failed read can cause as well as
 * real damage. A log behind its copy is not one: only a whole look finds that. */
const DOUBTFUL: ReadonlySet<Code> = new Set<Code>([
  "log-invalid",
  "log-replaced",
]);

/** How often in one pause the Hub looks again after such a verdict, before a
 * person must. */
const LOOKS_IN_DOUBT = 3;

/** The fields of the event `hub.recovery-pause`. */
export const PAUSE_EVENT = {
  sinceMs: "finite",
  code: { codes: [...FAILURE_CODES, ...PASSES] },
  needs: { codes: ["nothing", "room", "repair", "restart"] },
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

/** A fault that lasts longer than this does not pass without a person. */
const LONGEST_FAULT_MS = 60 * 60_000;

/** How SQLite, the kernel and PostgreSQL say that a disk is full. */
const FULL: ReadonlySet<string> = new Set([
  "log-full",
  "SQLITE_FULL",
  "ENOSPC",
  "EDQUOT",
  "53100",
]);

interface Tried {
  readonly needs: PauseReport["needs"] | "end";
  readonly problem?: string;
  /** The refusal of a try that can end otherwise the next time. */
  readonly code?: Code;
  /** Perhaps nothing but one read of the log failed. */
  readonly isInDoubt?: boolean;
}

/** Nobody knows whether a failure that no check explains can pass, so a person
 * must look at it. */
function triedWith(error: unknown): Tried {
  const refused = primary(error);
  const innermost = problemOf(refused);
  if (!(refused instanceof Refusal))
    return {
      needs: FULL.has(innermost) ? "room" : "restart",
      problem: innermost,
    };
  const { code } = refused;
  // A log in a file answers only `unavailable`, and its refusal says why.
  const problem = innermost === "unavailable" ? code : innermost;
  if (!passes.has(code)) {
    const isInDoubt = refused.mayBeFailedRead && DOUBTFUL.has(code);
    return { needs: "restart", problem, isInDoubt };
  }
  const isFull = FULL.has(code) || FULL.has(problem);
  return { needs: isFull ? "room" : "nothing", problem, code };
}

/** Keep a start that met a full disk until it has run as long as a service
 * manager wants, and only then let it end. Otherwise a disk that is full again
 * after the last look of a paused Hub ends a few quick starts, and the Hub
 * stays down. `requireRoom` tells a full disk from an error that hides it.
 * Every other failure ends the start at once. */
export async function holdFullStart(
  error: unknown,
  {
    clock,
    startedAtMs,
    requireRoom,
    onReport,
  }: Pick<PauseWatchOptions, "clock" | "startedAtMs" | "onReport"> & {
    readonly requireRoom: () => void;
  },
): Promise<void> {
  const { code = "storage-error", ...met } = triedWith(error);
  let { needs, problem } = met;
  if (needs === "nothing")
    try {
      requireRoom();
    } catch (cause) {
      ({ needs, problem } = triedWith(cause));
    }
  if (needs !== "room") return;
  onReport({ sinceMs: clock.wallMs(), cause: code, needs }, problem);
  const ranMs = clock.monotonicMs() - startedAtMs;
  await clock.sleep(Math.max(0, LEAST_RUN_MS - ranMs));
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
  /** The looks so far that left the recovery log in doubt. */
  let doubts = 0;

  function tell(next: PauseReport, problem?: string) {
    const known =
      report?.needs === next.needs &&
      report.cause === next.cause &&
      met === problem;
    report = next;
    met = problem;
    if (!known) onReport(next, problem);
  }

  /** Try once. A stop does not wait for it, and neither does the pause for one
   * that hangs. */
  async function tryStart(isLogInDoubt: boolean): Promise<Tried> {
    const over = new AbortController();
    try {
      return await Promise.race([
        proveStart(isLogInDoubt).then(() => ({ needs: "end" as const })),
        clock
          .sleep(LONGEST_PROOF_MS, AbortSignal.any([signal, over.signal]))
          .then(() => ({
            needs: "restart" as const,
            problem: "proof-timeout",
          })),
      ]);
    } catch (error) {
      return triedWith(error);
    } finally {
      over.abort();
    }
  }

  /** Tell what a try that proved no start came to, and whether another one is
   * to follow. */
  function looksAgain(
    { needs, problem, code, isInDoubt }: Tried & Pick<PauseReport, "needs">,
    { sinceMs, cause }: Pick<PauseReport, "sinceMs" | "cause">,
    lasts: boolean,
  ): boolean {
    if (isInDoubt && doubts < LOOKS_IN_DOUBT) {
      doubts += 1;
      // What the pause asks for stays, until it is sure to be something else.
      tell(report ?? { sinceMs, cause, needs: "nothing" }, problem);
      return true;
    }
    if (needs === "nothing" && code !== undefined && lasts)
      tell({ sinceMs, cause: code, needs: "repair" }, problem);
    else tell({ sinceMs, cause, needs }, problem);
    return needs !== "restart";
  }

  async function settle({ sinceMs, reason }: WriterPause) {
    const cause = failureFields(reason).code;
    if (!SETTLES.has(cause)) return tell({ sinceMs, cause, needs: "restart" });
    tell({ sinceMs, cause, needs: "nothing" });
    const beganAtMs = clock.monotonicMs();
    const runMs = beganAtMs - startedAtMs;
    let waitMs: number = Math.max(WAITS_MS[0], LEAST_RUN_MS - runMs);
    for (let tried = 1; ; tried += 1) {
      await clock.sleep(waitMs, signal);
      if (signal.aborted) return;
      const { needs, ...met } = await tryStart(doubts > 0);
      if (signal.aborted) return;
      if (needs === "end") return end(Refusal.pauseOver());
      const lasts = clock.monotonicMs() - beganAtMs >= LONGEST_FAULT_MS;
      if (!looksAgain({ ...met, needs }, { sinceMs, cause }, lasts)) return;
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
