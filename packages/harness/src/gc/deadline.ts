const LONGEST_LOCK_WAIT_SECONDS = 604_800;

/**
 * How long one scheduled collection may run: the machine heavy-run lock's
 * wait (`LOCK_TIMEOUT`, whole seconds, zero included; an hour unless set)
 * and two hours of work after it. A wait beyond the lock's own longest (a
 * week) is not a bound a timer can hold and falls back to the default.
 */
export function collectionDeadlineMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const timeout = env.LOCK_TIMEOUT ?? "";
  const seconds = /^[0-9]+$/.test(timeout) ? Number(timeout) : Number.NaN;
  return seconds <= LONGEST_LOCK_WAIT_SECONDS
    ? (seconds + 7200) * 1000
    : (3600 + 7200) * 1000;
}
