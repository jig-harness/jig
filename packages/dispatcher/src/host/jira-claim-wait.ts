// Scope: how long a step of a Jira claim, or of taking one back, is repeated
// after an answer that applied nothing or showed nothing yet, and in what words
// it ends when that is too long.
import { RateLimited, Unanswered } from "../publisher/problem.ts";
import { ProgramFailed } from "./process.ts";

/** The pauses between two reads for a change that Jira does not show yet.
 * Atlassian promises no time for the history and documents a lag of seconds to
 * minutes for its search alone, so the first reads come soon and the last one
 * after two minutes in all. Later than that a person has to look: "not shown"
 * never means "not done". */
export const SHOWN_AFTER_MS = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000,
] as const;
/** All these pauses together. The attempt holds its place on the host as long,
 * whatever Jira answers, and for one more request. */
export const SHOWN_WITHIN_MS = SHOWN_AFTER_MS.reduce((sum, ms) => sum + ms, 0);
const LONGEST_PAUSE_MS = 60_000;

/** Jira does not show enough yet. Reading again may. */
export class NotShown extends Unanswered {}

/** The step may not be repeated any more. The message is for the page. */
export class OutOfTime extends ProgramFailed {
  readonly why: "stopped" | "limit" | "silence";
  constructor(why: OutOfTime["why"], message: string) {
    super(message);
    this.why = why;
  }
}

/** How long to wait after a step that applied nothing: after a limit as long as
 * Jira asks, however often; after a silence or a late history as named above,
 * and then no more. Never longer than `leftMs`, and not at all when nothing
 * is left or Jira asks for more. */
function pauseAfter(
  error: Unanswered,
  count: number,
  leftMs: number,
): number | undefined {
  const next = SHOWN_AFTER_MS[count];
  const isLimit = error instanceof RateLimited;
  const askedMs = isLimit ? (error.retryAfterMs ?? 0) : 0;
  if (askedMs >= leftMs) return undefined;
  const ms = isLimit ? Math.max(next ?? LONGEST_PAUSE_MS, askedMs) : next;
  return ms && Math.min(ms, leftMs);
}

interface Patience {
  readonly now: () => number;
  /** Ends early when the signal does. */
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
  readonly endsAtMs: number;
}

export function patience({ now, wait, signal, endsAtMs }: Patience) {
  /** Whether the work may go on after a pause within its lease. */
  async function waited(ms: number): Promise<boolean> {
    if (signal.aborted || now() + ms >= endsAtMs) return false;
    await wait(ms, signal);
    return !signal.aborted && now() < endsAtMs;
  }

  function outOfTime(error: Unanswered, isLease: boolean) {
    const { message } = error;
    if (signal.aborted)
      return new OutOfTime("stopped", "Jig was told to stop meanwhile");
    if (!(error instanceof RateLimited))
      return new OutOfTime("silence", message);
    return new OutOfTime(
      "limit",
      isLease
        ? `The lease is too short to go on: ${message}`
        : `Jira's limit lasts longer than Jig waits for this step: ${message}`,
    );
  }

  /** Repeats a step that applied nothing, for as long as `pauseAfter` says and
   * the lease lasts, and not after `untilMs`. */
  async function patiently<T>(
    step: () => Promise<T>,
    untilMs = Infinity,
  ): Promise<T> {
    for (let count = 0; ; count += 1) {
      const tried = await step().then(
        (value) => ({ value }),
        (error: unknown) => {
          if (error instanceof Unanswered) return { error };
          throw error;
        },
      );
      if ("value" in tried) return tried.value;
      const { error } = tried;
      const ms = pauseAfter(error, count, untilMs - now());
      if (ms === undefined || !(await waited(ms)))
        throw outOfTime(error, ms !== undefined);
    }
  }
  return { waited, patiently };
}
