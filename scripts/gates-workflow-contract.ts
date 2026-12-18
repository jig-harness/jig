import { isTimingsEnv } from "./test.ts";

/** The exact environment a sharded suite step sets to read and write timings. */
export type TimingEnv = Readonly<Record<string, string>>;

// What gates.yml and nightly.yml must hold for the separate suites to run, which
// gates.test.ts compares them with.
export type SuiteContract = {
  if?: string;
  needs?: string | string[];
  stepIf?: string;
  /** Whether the suite may set the nightly's baseline environment: only a nightly contract does. */
  nightly?: boolean;
  /** The exact timing environment its suite step may set, when it reads or writes timings. */
  timings?: TimingEnv;
};

/**
 * The timing cache keys the workflows share. A run pins one snapshot under
 * `TIMINGS_PIN_KEY` before any suite leg starts, every suite leg of every
 * attempt restores that exact snapshot, and the refresh job merges onto it and
 * publishes the refreshed map for later runs under `TIMINGS_REFRESH_KEY`.
 */
export const TIMINGS_PIN_KEY = `test-timings-pin-v1-\${{ runner.os }}-\${{ github.run_id }}`;
export const TIMINGS_REFRESH_KEY = `test-timings-v1-\${{ runner.os }}-\${{ github.run_id }}-\${{ github.run_attempt }}`;
export const TIMINGS_RESTORE_PREFIX = `test-timings-v1-\${{ runner.os }}-`;
/** The job that pins a run's snapshot, and the best-effort timing upload step. */
export const PIN_JOB = "pin-timings";
export const TIMINGS_UPLOAD_STEP =
  "Upload shard timings for main cache refresh";

/**
 * The one timing input and output a sharded suite step sets, per workflow and
 * job: every filename, leg condition and index is the one that job's matrix
 * reads, and only `main` passes write an output.
 */
const TIMINGS_INPUT = `\${{ runner.temp }}/test-timings/timings.json`;
const output = (main: string, file: string, args: string, leg = "") =>
  `\${{ ${main} && ${leg}format('{0}/test-timings-out/${file}', runner.temp, ${args}) || '' }}`;
const PR_OUTPUT = `github.event_name == 'push' && github.ref == 'refs/heads/main'`;
const MAIN_OUTPUT = `github.ref == 'refs/heads/main'`;

const GATE_SET_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    PR_OUTPUT,
    "gate-set-{1}.json",
    "strategy.job-index",
    "matrix.part == 'tests' && ",
  ),
};
const PR_DRIVE_PR_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(PR_OUTPUT, "drive-pr-{1}.json", "matrix.shard"),
};
const NIGHTLY_GATE_SET_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    MAIN_OUTPUT,
    "{1}-gate-set-{2}.json",
    "matrix.os, strategy.job-index",
    "matrix.part != 'checks' && ",
  ),
};
const NIGHTLY_DRIVE_PR_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    MAIN_OUTPUT,
    "macos-drive-pr-{1}.json",
    "matrix.shard",
  ),
};
const NIGHTLY_WINDOWS_DRIVE_PR_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    MAIN_OUTPUT,
    "windows-drive-pr-{1}.json",
    "matrix.shard",
  ),
};

export const TIMINGS_STEP_ENV: Record<string, Record<string, TimingEnv>> = {
  "gates.yml": {
    "gate-set": GATE_SET_TIMINGS,
    "drive-pr-suite": PR_DRIVE_PR_TIMINGS,
  },
  "nightly.yml": {
    "platform-gates": NIGHTLY_GATE_SET_TIMINGS,
    "drive-pr-suite": NIGHTLY_DRIVE_PR_TIMINGS,
    "drive-pr-suite-windows": NIGHTLY_WINDOWS_DRIVE_PR_TIMINGS,
  },
};

// On pull requests the drive-pr suite runs when its area is affected, the CI
// hold is off and the event is not another label's, after the jobs that resolve
// the areas and pin the run's timing snapshot; every night it runs
// unconditionally after the pin. The website's suite runs in the gate-set job,
// which runs whenever the hold is off and the event is not another label's, as
// a step selected by the website area and run in the one matrix leg that takes
// the checks part, so no other leg repeats it.
export const DRIVE_PR_AREA = `contains(needs.areas.outputs.areas, '"drive-pr"')`;
const NOT_HELD = `!contains(github.event.pull_request.labels.*.name, 'ci:hold')`;
const NOT_A_MIRROR = `!(github.event.label.name && github.event.label.name != 'ci:hold')`;
export const PR_SUITE: SuiteContract = {
  needs: ["areas", PIN_JOB],
  if: `\${{ ${DRIVE_PR_AREA} && ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
  timings: PR_DRIVE_PR_TIMINGS,
};
// The gate-set job's legs are the matrix the change-area resolution writes
// (scripts/area-validation.ts), which always holds the checks leg.
export const GATE_SET_MATRIX = `\${{ fromJSON(needs.areas.outputs.matrix) }}`;
export const WEBSITE_STEP = `\${{ !cancelled() && contains(needs.areas.outputs.areas, '"website"') && matrix.part == 'checks' }}`;
export const PR_WEBSITE_SUITE: SuiteContract = {
  needs: ["areas", PIN_JOB],
  if: `\${{ ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
  stepIf: WEBSITE_STEP,
};
// Pull requests list the hold label's events beside the default types.
export const PR_TRIGGERS = {
  pull_request: {
    types: ["opened", "synchronize", "reopened", "labeled", "unlabeled"],
  },
  push: { branches: ["main"] },
};
export const NIGHTLY_TRIGGERS = {
  schedule: [{ cron: "17 3 * * *" }],
  workflow_dispatch: null,
};

/** The suite contract a job in the real workflows runs under, taking its triggers. */
export function suiteContract(
  workflow: string,
  job: string,
  on: unknown,
): SuiteContract & { on: unknown } {
  if (workflow === "gates.yml")
    return { ...(job === "gate-set" ? PR_WEBSITE_SUITE : PR_SUITE), on };
  if (job === "website") return { on, nightly: true };
  const timings =
    job === "drive-pr-suite-windows"
      ? NIGHTLY_WINDOWS_DRIVE_PR_TIMINGS
      : NIGHTLY_DRIVE_PR_TIMINGS;
  return { on, nightly: true, needs: PIN_JOB, timings };
}

// The nightly's known-failure baseline (scripts/nightly/invocation.ts) is the
// one failure-classifying environment a suite's job and step may set, since it
// decides which failures fail the suite: the job names itself, and the step
// names the baseline `bun run gates` checks (scripts/check-nightly-baseline.ts)
// and a folder for its results. Any other variable, or another baseline file,
// does not count, and a contract that is not the nightly's (`nightly` unset)
// takes none of them, since a pull request's suite must not be able to excuse
// its own failures. Suite steps may also set exactly the timing variables
// their job's contract names (`scripts/test.ts`), which only move files
// between shards and never excuse failures.
const NIGHTLY_ENV: Record<"job" | "step", Record<string, RegExp>> = {
  job: { JIG_NIGHTLY_JOB: /^[^\n]+$/ },
  step: {
    JIG_NIGHTLY_BASELINE: /^\.config\/nightly-baseline\.yaml$/,
    JIG_NIGHTLY_RESULTS: /^\$\{\{ runner\.temp \}\}\/nightly-results$/,
  },
};

const sameEnv = (
  actual: Record<string, unknown>,
  expected: TimingEnv,
): boolean => {
  const names = Object.keys(actual);
  return (
    names.length === Object.keys(expected).length &&
    names.every((name) => actual[name] === expected[name])
  );
};

export function nightlyEnvAllowed(
  env: unknown,
  scope: "job" | "step",
  nightly = false,
  timings?: TimingEnv,
): boolean {
  if (env === undefined) return true;
  if (typeof env !== "object" || env === null || Array.isArray(env))
    return false;
  const record = env as Record<string, unknown>;
  if (scope === "step") {
    const actual = Object.fromEntries(
      Object.entries(record).filter(([name]) => isTimingsEnv(name)),
    );
    if (
      Object.keys(actual).length > 0 &&
      (timings === undefined || !sameEnv(actual, timings))
    )
      return false;
  }
  const allowed: Record<string, RegExp> =
    scope === "step"
      ? nightly
        ? NIGHTLY_ENV.step
        : {}
      : nightly
        ? NIGHTLY_ENV.job
        : {};
  return Object.entries(record).every(([name, value]) => {
    if (scope === "step" && isTimingsEnv(name)) return timings !== undefined;
    const shape = allowed[name];
    return (
      shape !== undefined && typeof value === "string" && shape.test(value)
    );
  });
}

/**
 * Whether `run` takes every shard of the suite in `dir` from the job's
 * matrix, and the matrix lists every shard from 1 to the command's total.
 */
export function runsEveryShard(
  run: string,
  dir: string,
  shards: unknown,
): boolean {
  const sharded = run.match(
    new RegExp(
      `^bun run test --shard=\\$\\{\\{ matrix\\.shard \\}\\}/([1-9][0-9]*) \\./${dir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`,
    ),
  );
  if (!sharded) return false;
  const total = Number(sharded[1]);
  return (
    Array.isArray(shards) &&
    shards.length === total &&
    shards.every((shard, i) => shard === i + 1)
  );
}
