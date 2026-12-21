/** Variables the harness refuses to start under: they change the program that runs. */
const ALTERING = /^(?:BUN_.*|NODE_OPTIONS)$/;
/** Where Bun and its global packages are kept: the harness accepts these. */
const SHELL_SETTING = /^BUN_INSTALL(?:_.*)?$/;

/** A copy of `env` without the names the harness refuses, for a test that starts the harness. */
export function harnessEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !ALTERING.test(name) || SHELL_SETTING.test(name),
    ),
  );
}

/**
 * A fixed-offset time zone at least six hours away from midnight at `now`,
 * paired with its weekday (0 = Sunday .. 6 = Saturday), so a spawned
 * `gc --scheduled` run never crosses midnight between setup and execution.
 */
export function scheduledZone(now = Temporal.Now.instant()): {
  readonly tz: "UTC" | "Etc/GMT+12";
  readonly weekday: number;
} {
  const utcHour = now.toZonedDateTimeISO("UTC").hour;
  const tz = utcHour >= 6 && utcHour < 18 ? "UTC" : "Etc/GMT+12";
  return { tz, weekday: now.toZonedDateTimeISO(tz).dayOfWeek % 7 };
}
