/**
 * The environment variables a drive or one of its passes carries into every
 * process it starts, which a test process must not read as its own. A test
 * that needs one sets it itself.
 *
 * `DRIVE_PR_*` is the drive's family (`DRIVE_PR_WORKTREE`,
 * `DRIVE_PR_TARGET`, `DRIVE_PR_SESSION`, `DRIVE_PR_STATE_DIR` and the rest),
 * `JIG_DRIVE_PASS_*` is the pass's (`JIG_DRIVE_PASS_GUARD`,
 * `JIG_DRIVE_PASS_TOKEN`, `JIG_DRIVE_PASS_SHIM_DIR` and the rest), and
 * `JIG_TURN_BUDGET_*` holds the pass's turn-budget knobs. `JIG_LAUNCH`,
 * `JIG_DISPATCHED_FROM` and `JIG_TARGETED_CHECKS` name the launch the
 * process came from; `JIG_TURN_BUDGET` is the budget itself, and
 * `JIG_OUTBOUND_CALLER` names the drive or pass that makes an outbound
 * call.
 *
 * The test preload, the suite runner and a dispatched run's targeted tests
 * all remove this list, so a new pass variable is added here once.
 */
export const PASS_ENV_PREFIXES = [
  "DRIVE_PR_",
  "JIG_DRIVE_PASS_",
  "JIG_TURN_BUDGET_",
] as const;

export const PASS_ENV_VARIABLES = [
  "JIG_LAUNCH",
  "JIG_DISPATCHED_FROM",
  "JIG_TARGETED_CHECKS",
  "JIG_TURN_BUDGET",
  "JIG_OUTBOUND_CALLER",
] as const;

/** Whether `name` is one of the variables a drive or pass carries into a test. */
export function isPassEnv(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    PASS_ENV_VARIABLES.some((variable) => variable === upper) ||
    PASS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

/** `env` without the variables a drive or pass carries. */
export function withoutPassEnv<T extends Record<string, string | undefined>>(
  env: T,
): T {
  const clean = { ...env };
  for (const name of Object.keys(clean))
    if (isPassEnv(name)) delete clean[name];
  return clean;
}

/** Delete the variables a drive or pass carries from `env` in place. */
export function deletePassEnv(env: Record<string, string | undefined>): void {
  for (const name of Object.keys(env)) if (isPassEnv(name)) delete env[name];
}
