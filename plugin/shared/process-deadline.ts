/** Deadlines settle independently of inherited pipes still held by descendants. */
import type { ChildProcess } from "node:child_process";
import type { ProcessTimers } from "./process-output.ts";

/** Whether a run is deadlined, by a length or an absolute instant; on POSIX its child then leads its own group, so the deadline reaches every descendant. */
export function isDeadlined(opts: {
  timeoutSec?: number;
  deadlineAt?: number;
}): boolean {
  return opts.timeoutSec !== undefined || opts.deadlineAt !== undefined;
}

/** Call `stop` once `signal` aborts, at once when it already has; the answer unsubscribes. */
export function onAbort(
  signal: AbortSignal | undefined,
  stop: () => void,
): () => void {
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  return () => signal?.removeEventListener("abort", stop);
}

export function armProcessDeadline(
  child: ChildProcess,
  timers: ProcessTimers,
  timeoutSec: number | undefined,
  graceMs: () => number,
  onTimeout: () => void,
  signalTree: (signal: NodeJS.Signals) => void,
  settle: (code: number) => void,
): void {
  if (timeoutSec === undefined) return;
  timers.kill = setTimeout(() => {
    onTimeout();
    signalTree("SIGTERM");
    timers.escalate = setTimeout(() => {
      killAndReleasePipes(child, signalTree);
      settle(124);
    }, graceMs());
  }, timeoutSec * 1000);
}

function killAndReleasePipes(
  child: ChildProcess,
  signalTree: (signal: NodeJS.Signals) => void,
): void {
  signalTree("SIGKILL");
  // Descendants can leave the process group while still holding these pipes.
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

/** Grace between a cancellation's SIGTERM and the SIGKILL behind it. */
const CANCEL_KILL_GRACE_MS = 250;

/**
 * Stop the child for a cancellation: SIGTERM now, and SIGKILL after a short
 * grace, so a child that ignores SIGTERM does not outlive its cancellation.
 */
export function stopOnCancel(
  child: ChildProcess,
  timers: ProcessTimers,
  signalTree: (signal: NodeJS.Signals) => void,
  settle: () => void,
): void {
  signalTree("SIGTERM");
  timers.stop ??= setTimeout(() => {
    killAndReleasePipes(child, signalTree);
    settle();
  }, CANCEL_KILL_GRACE_MS);
}
