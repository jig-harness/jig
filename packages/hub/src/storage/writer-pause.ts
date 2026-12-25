// Scope: the pause of a Hub's writer: what begins it, and what it is told of.
import type { RecoveryFailureCode } from "../recovery-log/port.ts";
import { refuse } from "./connection.ts";
import type { FailureContext } from "./recover.ts";

/** Since when a Hub decides nothing more, and what stopped it. */
export interface WriterPause {
  readonly sinceMs: number;
  readonly reason: unknown;
}

export function writerPause(options: {
  readonly now: () => number;
  readonly onBegan: (reason: unknown, context?: FailureContext) => void;
  /** Whether the log refuses everything since a write of its own failed. */
  readonly logStopped: () => boolean;
}) {
  let paused = false;
  const began = Promise.withResolvers<WriterPause>();

  /** Pauses for good, and reports why once: callers that find the same cause
   * while the first one is pausing add nothing. */
  function pause(reason?: unknown, context?: FailureContext) {
    const first = !paused;
    paused = true;
    if (first && reason !== undefined) {
      options.onBegan(reason, context);
      began.resolve({ sinceMs: options.now(), reason });
    }
    return refuse("recovery-paused");
  }

  /** Another start moved the fence, or the log is no longer the one this run
   * writes, or it has stopped. Any other unavailable log can come back, so it
   * pauses nothing here. */
  function pauseForGood(code: RecoveryFailureCode) {
    if (
      code === "stale-fence" ||
      code === "invalid-anchor-evidence" ||
      options.logStopped()
    )
      pause(code);
  }

  return {
    pause,
    pauseForGood,
    hasPaused: () => paused,
    /** Settles when a failure pauses the writer. */
    whenPaused: began.promise,
  };
}
