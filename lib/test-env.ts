import { join } from "node:path";

// Windows spells the search path variable `Path`, and Bun's `process.env` keeps
// that spelling when it is spread into an object. A test that builds a child's
// environment as `{ ...process.env, PATH: stubDir + delimiter + ... }` then
// holds both `Path` and `PATH`; the child's environment block carries both,
// Windows reads the first (`Path`), and the stub directory is silently
// ignored, so the real `gh` runs. Spelling the variable `PATH` in the test
// process makes the spread, and every override of it, name the one variable.
// Applied by test-env-preload.ts; a no-op where the variable is already
// spelled `PATH`, as it is everywhere but Windows.

/** Renames every case variant of `PATH` in `env` to `PATH`, in place. */
export function normalizePathKey(
  env: Record<string, string | undefined>,
): void {
  let value: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== "path") continue;
    value ??= env[key];
    if (key !== "PATH") delete env[key];
  }
  if (value !== undefined) env.PATH = env.PATH ?? value;
}

/**
 * The environment variables a drive, one of its passes or the agent harness
 * carries into every process it starts, which a test process must not read as
 * its own. A test that needs one sets it itself.
 *
 * `DRIVE_PR_*` is the drive's family (`DRIVE_PR_WORKTREE`,
 * `DRIVE_PR_TARGET`, `DRIVE_PR_SESSION`, `DRIVE_PR_STATE_DIR` and the rest),
 * `JIG_DRIVE_PASS_*` is the pass's (`JIG_DRIVE_PASS_GUARD`,
 * `JIG_DRIVE_PASS_TOKEN`, `JIG_DRIVE_PASS_SHIM_DIR` and the rest), and
 * `JIG_TURN_BUDGET_*` holds the pass's turn-budget knobs. `JIG_LAUNCH`,
 * `JIG_DISPATCHED_FROM` and `JIG_TARGETED_CHECKS` name the launch the
 * process came from. `JIG_SESSION_ID` identifies the pass, and
 * `JIG_DRIVER_REPORT` names the enclosing driver's report.
 * `JIG_TURN_BUDGET` is the budget itself, and `JIG_OUTBOUND_CALLER` names
 * the drive or pass making an outbound call. `CLAUDE_PID` is the interactive
 * agent harness's process id: the drive's session ladder reads it when no
 * `DRIVE_PR_SESSION` names one, so a suite run inside a session would
 * otherwise let one fixture spawn claim a lease as that live session while a
 * sibling spawned sessionless is refused.
 *
 * The test preload, the suite runner and a dispatched run's targeted tests
 * all remove this list, so a new pass variable is added here once, and to the
 * tests' own list (test-helpers/pass-env-keys.ts).
 */
export const PASS_ENV_PREFIXES = [
  "DRIVE_PR_",
  "JIG_DRIVE_PASS_",
  "JIG_TURN_BUDGET_",
] as const;

export const PASS_ENV_VARIABLES = [
  "CLAUDE_PID",
  "JIG_DISPATCHED_FROM",
  "JIG_DRIVER_REPORT",
  "JIG_LAUNCH",
  "JIG_OUTBOUND_CALLER",
  "JIG_SESSION_ID",
  "JIG_TARGETED_CHECKS",
  "JIG_TURN_BUDGET",
] as const;

function isPassEnv(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    PASS_ENV_VARIABLES.some((variable) => variable === upper) ||
    PASS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

/** Remove drive, pass and harness session variables while preserving command routing. */
export function deletePassEnv(env: Record<string, string | undefined>): void {
  for (const name of Object.keys(env)) if (isPassEnv(name)) delete env[name];
}

/** A copy of `env` cleaned as {@link deletePassEnv} cleans it. */
export function withoutPassEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const clean = { ...env };
  deletePassEnv(clean);
  return clean;
}

/**
 * The drive-pr directory overrides the test preload sets, each under the
 * per-process temp scope. The one place their directory names are written.
 */
export function scopedDrivePrDirs(scope: string) {
  return {
    DRIVE_PR_STATE_DIR: join(scope, "drive-pr-state"),
    DRIVE_PR_HANDOFF_DIR: join(scope, "drive-pr-handoff"),
    DRIVE_PR_MAILBOX_DIR: join(scope, "drive-pr-mailbox"),
  };
}
