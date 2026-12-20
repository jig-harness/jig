/**
 * How long one scheduled collection may run: the machine heavy-run lock's
 * wait (`LOCK_TIMEOUT`, whole seconds, zero included; an hour unless set)
 * and two hours of work after it. A value too large to represent as a
 * finite number is not a bound and falls back to the default.
 */
export function collectionDeadlineMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const timeout = env.LOCK_TIMEOUT ?? "";
  const given = /^[0-9]+$/.test(timeout)
    ? (Number(timeout) + 7200) * 1000
    : Number.NaN;
  return Number.isFinite(given) ? given : (3600 + 7200) * 1000;
}
