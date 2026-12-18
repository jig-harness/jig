// Scope: the environment variables a test run scrubs from nested runs: the
// file-duration check's and the selection audit's. The test launcher loads
// this file on every run, so it imports nothing; the duration check and the
// audit's record writers load only where they run.

type Env = Record<string, string | undefined>;

/** Directory where full runs record failures for the selection audit. */
export const AUDIT_RESULTS_ENV = "JIG_SELECTION_AUDIT_RESULTS";

/** The producer (Actions job name, matrix leg included) a record is attributed to. */
export const AUDIT_PRODUCER_ENV = "JIG_SELECTION_AUDIT_PRODUCER";

/** Explicit override listing failed producer (job) names, for local runs. */
export const FAILED_JOBS_ENV = "JIG_SELECTION_AUDIT_FAILED_JOBS";

/** The workflow's failure-record download outcome (`actions/download-artifact`). */
export const DOWNLOAD_ENV = "JIG_SELECTION_AUDIT_DOWNLOAD";

/** Strip the audit-results directory and failed-job names so nested test subprocesses never write into CI's folder or read CI's jobs. */
export function withoutSelectionAuditEnv<T extends Env>(env: T): T {
  const clean = { ...env };
  delete clean[AUDIT_RESULTS_ENV];
  delete clean[FAILED_JOBS_ENV];
  delete clean[DOWNLOAD_ENV];
  delete clean[AUDIT_PRODUCER_ENV];
  return clean;
}

export const DURATION_CHECK_ENV = "JIG_TEST_DURATION_CHECK";
export const DURATION_BASELINE_ENV = "JIG_TEST_DURATION_BASELINE";
const DURATION_ENV_VARS = [DURATION_CHECK_ENV, DURATION_BASELINE_ENV];

/** The environment without the duration-check variables, for child test processes. */
export function withoutDurationEnv<T extends Env>(env: T): T {
  const clean = { ...env };
  for (const name of DURATION_ENV_VARS) delete clean[name];
  return clean;
}

/** Whether `scripts/test.ts` should check file durations for this invocation. */
export function shouldCheckDurations(
  env: Env,
  platform: string = process.platform,
  nightly = false,
): boolean {
  const explicit = env[DURATION_CHECK_ENV];
  if (explicit === "1") return true;
  if (explicit === "0") return false;
  const ci = env.CI === "true" || env.CI === "1";
  return ci && platform === "linux" && !nightly;
}
