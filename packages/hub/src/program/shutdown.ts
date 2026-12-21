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
 * leaving the rest to close both stores and flush the bounded logger. */
export function listenerDrainMs(
  shutdownMs: number,
  startedAtMs: number | undefined,
  nowMs: number,
): number {
  const remainingMs =
    startedAtMs === undefined
      ? shutdownMs
      : Math.max(0, shutdownMs - Math.max(0, nowMs - startedAtMs));
  return Math.floor(remainingMs * 0.8);
}
