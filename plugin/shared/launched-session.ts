/**
 * Whether this process runs in a session the line started: a dispatched
 * launch, or a drive's pass. The dispatcher (`main`'s release) sets
 * `JIG_LAUNCH` to the launch record it runs, and a driver
 * (`skills/drive-pr/scripts/lib/driver/main.ts`) hands every pass it starts
 * the launch it inherited or, for a drive nobody dispatched, its own name:
 * the pull request and the driver generation. Every process the session
 * starts inherits it.
 *
 * Earlier releases used `JIG_LAUNCH` to refuse commands reserved for a
 * person. Sessions still carry it so skills can identify their launch.
 *
 * A drive a dispatched session armed also knows that launch when it does not
 * run under it: a terminal tab's login shell does not inherit `JIG_LAUNCH`,
 * so the arm hands the tab `JIG_DISPATCHED_FROM` instead, and the driver
 * hands it on to every pass. It says only where the drive came from (Jig's
 * gate command reads it to choose the targeted form); what a pass reports as
 * its launch stays `JIG_LAUNCH`, since the pickup's launch record ends
 * before its drive does.
 *
 * A drive nobody dispatched can still ask for the targeted local checks: its
 * arm records the choice with the drive (`--targeted-checks`), and the driver
 * hands it to every pass as `JIG_TARGETED_CHECKS=1`, or removes the variable
 * when the drive did not opt in. It is a variable of its own, never a launch
 * record id: `JIG_LAUNCH` and `JIG_DISPATCHED_FROM` keep their meaning, and
 * nothing that reads them as "this came from the dispatcher" changes. Jig's
 * gate command reads it beside a launch id.
 */

/** The variable a session the line started carries. */
const LAUNCH_VARIABLE = "JIG_LAUNCH";

/** The variable naming the dispatched launch a drive was armed from. */
export const DISPATCHED_FROM_VARIABLE = "JIG_DISPATCHED_FROM";

/** The variable a drive's passes carry when the drive opted in to the targeted local checks. */
export const TARGETED_CHECKS_VARIABLE = "JIG_TARGETED_CHECKS";

/** A launch record's id: `<yyyymmdd>T<hhmmss>Z-<8 hex>`. */
const dispatchLaunchId = /^\d{8}T\d{6}Z-[a-f\d]{8}$/;

/** The variable naming the session this process runs in. */
export const SESSION_VARIABLE = "JIG_SESSION_ID";

/** The launch this process runs under, or `null` outside a session the line started. */
export function launchOf(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const value = (env[LAUNCH_VARIABLE] ?? "").trim();
  return value === "" ? null : value;
}

/** What a drive's passes carry: the launch the driver inherited, else the driver itself. */
export function passLaunch(
  env: Record<string, string | undefined>,
  pr: string,
  generation: number,
): string {
  return launchOf(env) ?? `drive-pr ${pr} driver ${generation}`;
}

/**
 * The dispatcher's launch record this process comes from: the one it runs
 * under (`JIG_LAUNCH`), else the one its drive was armed from
 * (`JIG_DISPATCHED_FROM`); `null` when neither names a launch record, as in
 * a drive armed outside any dispatched session, whose passes carry the
 * driver's own name.
 */
export function dispatchedFrom(
  env: Record<string, string | undefined> = process.env,
): string | null {
  for (const name of [LAUNCH_VARIABLE, DISPATCHED_FROM_VARIABLE]) {
    const value = (env[name] ?? "").trim();
    if (dispatchLaunchId.test(value)) return value;
  }
  return null;
}

/**
 * The launch variables a drive's passes carry: `JIG_LAUNCH` as `passLaunch`
 * names it, and the dispatched launch the drive came from, when there is one,
 * as `JIG_DISPATCHED_FROM`.
 */
export function passLaunchEnv(
  env: Record<string, string | undefined>,
  pr: string,
  generation: number,
): Record<string, string> {
  const origin = dispatchedFrom(env);
  return {
    [LAUNCH_VARIABLE]: passLaunch(env, pr, generation),
    ...(origin === null ? {} : { [DISPATCHED_FROM_VARIABLE]: origin }),
  };
}

/** Whether this process runs in a drive that opted in to the targeted local checks: only the exact value `1` counts. */
export function targetedChecksOptedIn(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[TARGETED_CHECKS_VARIABLE] === "1";
}
