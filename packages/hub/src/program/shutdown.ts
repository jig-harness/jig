// One deadline over the whole stop: listeners, recovery log, database and the
// logger's flush. A close that stalls past it ends the process, so a stop
// never outlives the configured limit.
export function armShutdownDeadline(ms: number, expire: () => void) {
  const timer = setTimeout(expire, ms);
  // Only a still-busy process needs the deadline; an idle one exits by itself.
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
}
