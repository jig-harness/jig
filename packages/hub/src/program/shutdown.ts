// One deadline over the whole stop: listeners, recovery log, database and the
// logger's flush. A close that stalls past it ends the process, so a stop
// never outlives the configured limit.
export function armShutdownDeadline(ms: number, expire: () => void) {
  const timer = setTimeout(expire, ms);
  // Only a still-busy process needs the deadline; an idle one exits by itself.
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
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

/** Let a stop unwind startup and cancel its work through ordinary disposal. */
export function startedBeforeStop(started: Promise<void>, stop: Promise<void>) {
  return Promise.race([started.then(() => true), stop.then(() => false)]);
}
