import { closeSync, constants, fstatSync, openSync, writeSync } from "node:fs";

// One deadline over the whole stop: listeners, recovery log, database and the
// logger's flush. A close that stalls past it ends the process, so a stop
// never outlives the configured limit by more than `LAST_LINES_MS`.
export function armShutdownDeadline(ms: number, expire: () => void) {
  const timer = setTimeout(expire, ms);
  // Only a still-busy process needs the deadline; an idle one exits by itself.
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
}

/** How long the records before the deadline's kill may wait for a lagging
 * reader of standard error. */
export const LAST_LINES_MS = 1_000;

/** Where the last lines go. The runtime makes a socket on standard error (a
 * spawned child's, the journal's) non-blocking, so a write to it fails while
 * its reader lags. A pipe inherited from a shell stays blocking, and a write
 * to a full one would wait in the kernel past any bound: such a pipe is opened
 * again, non-blocking, which leaves the flags its other holders share alone.
 * A terminal whose output is stopped (Ctrl+S) blocks the same way. One that
 * belongs to another user (`sudo -u`) cannot be opened again: write to it as
 * it is, rather than lose the records. */
function lastLinesTarget() {
  const stat = fstatSync(2);
  const terminal = stat.isCharacterDevice();
  if (!terminal && !stat.isFIFO()) return 2;
  try {
    return openSync(
      "/proc/self/fd/2",
      constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOCTTY,
    );
  } catch (error) {
    if (terminal) return 2;
    throw error;
  }
}

/** Write text to standard error synchronously, as the last act before the
 * process kills itself. Retry a full reader briefly, then give up: a stalled
 * reader must not hold back the kill. Returns whether all of it was written;
 * throws when standard error cannot be reached at all. */
function writeLastLines(text: string, boundMs = LAST_LINES_MS) {
  const target = lastLinesTarget();
  const bytes = Buffer.from(text);
  const until = performance.now() + boundMs;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  let written = 0;
  try {
    while (written < bytes.length) {
      try {
        written += writeSync(target, bytes, written);
      } catch (error) {
        const full = (error as { code?: unknown }).code === "EAGAIN";
        if (!full || performance.now() >= until) return false;
        Atomics.wait(nap, 0, 0, 2);
      }
    }
    return true;
  } finally {
    if (target !== 2) closeSync(target);
  }
}

/** Name the stop step still running, then the deadline, on adjacent lines. */
export function reportShutdownDeadline(step: string, milliseconds: number) {
  const running = JSON.stringify({
    event: "hub.shutdown-step",
    step,
    milliseconds,
  });
  const deadline = JSON.stringify({ event: "hub.shutdown-deadline" });
  return writeLastLines(`${running}\n${deadline}\n`);
}

/** Share of the remaining shutdown budget given to draining HTTP listeners,
 * preserving the full post-listener reserve of `shutdownMs` to close both
 * stores and flush the bounded logger. */
export function listenerDrainMs(
  shutdownMs: number,
  startedAtMs: number | undefined,
  nowMs: number,
): number {
  const reserveMs = shutdownMs - Math.floor(shutdownMs * 0.8);
  const remainingMs =
    startedAtMs === undefined
      ? shutdownMs
      : Math.max(0, shutdownMs - Math.max(0, nowMs - startedAtMs));
  return Math.max(0, remainingMs - reserveMs);
}

type DisposableResource = {
  [Symbol.dispose]?: () => void;
  [Symbol.asyncDispose]?: () => unknown;
};

// Mark the disposal that is running, so a shutdown deadline can name it.
export function stopStep(
  track: (step: string) => void,
  step: string,
  resource: DisposableResource,
): AsyncDisposable;
export function stopStep(
  track: (step: string) => void,
  step: string,
  resource: DisposableResource | undefined,
): AsyncDisposable | undefined;
export function stopStep(
  track: (step: string) => void,
  step: string,
  resource: DisposableResource | undefined,
): AsyncDisposable | undefined {
  if (resource === undefined) return undefined;
  return {
    async [Symbol.asyncDispose]() {
      track(step);
      const asyncDispose = resource[Symbol.asyncDispose];
      if (asyncDispose !== undefined) {
        await asyncDispose.call(resource);
        return;
      }
      resource[Symbol.dispose]?.call(resource);
    },
  };
}
