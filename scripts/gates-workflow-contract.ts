import { isTimingsEnv } from "./test.ts";

/** The exact environment a sharded suite step sets to read and write timings. */
export type TimingEnv = Readonly<Record<string, string>>;

// What gates.yml and nightly.yml must hold for the separate suites to run, which
// gates.test.ts compares them with.
export type SuiteContract = {
  if?: string;
  needs?: string | string[];
  stepIf?: string;
  /** Additional step env variables required and allowed beyond nightly baseline env. */
  stepEnv?: Record<string, RegExp>;
  /** Whether the suite may set the nightly's baseline environment: only a nightly contract does. */
  nightly?: boolean;
  /** The exact timing environment its suite step may set, when it reads or writes timings. */
  timings?: TimingEnv;
};

/**
 * The timing lookups and keys the workflows share. A run pins one snapshot
 * before any suite leg starts and publishes it as `TIMINGS_PIN_ARTIFACT`, a
 * run-scoped artifact kept for `PIN_RETENTION_DAYS` (the window in which
 * GitHub allows a re-run) that every suite leg of every attempt downloads
 * once the pin job has succeeded (`PIN_READY`), so a rerun recovers the
 * pinned snapshot even after a cache eviction. On the first attempt a failed
 * pin makes every suite leg skip the download and fall back to the default
 * split together, so all legs compute the same shard assignments and checks
 * still run; a failed upload fails the pin job. The first attempt decides
 * the split of every attempt: a re-run keeps the artifact the first attempt
 * published and uploads nothing, and the pin job fails when it cannot
 * confirm that the first attempt's pin job succeeded (a failed pin, an
 * unreadable or empty job listing). On a re-run (`PIN_RERUN_UNCONFIRMED`)
 * every sharded test leg fails unless the pin job succeeded, whatever the
 * way it failed, rather than running a split that may differ from the
 * shards that already ran. The pin job
 * looks up the latest shared map through `TIMINGS_RESTORE_PREFIX` under
 * `TIMINGS_PIN_KEY` (a key no job saves), and the refresh job merges onto
 * the latest shared map at refresh time under `TIMINGS_REFRESH_LOOKUP_KEY`,
 * then publishes the refreshed map under `TIMINGS_REFRESH_KEY`.
 */
export const TIMINGS_PIN_KEY = `test-timings-pin-v1-\${{ runner.os }}-\${{ github.run_id }}`;
export const TIMINGS_PIN_ARTIFACT = `test-timings-pin-\${{ runner.os }}-\${{ github.sha }}`;
export const TIMINGS_REFRESH_KEY = `test-timings-v1-\${{ runner.os }}-\${{ github.run_id }}-\${{ github.run_attempt }}`;
export const TIMINGS_REFRESH_LOOKUP_KEY = `test-timings-base-v1-\${{ runner.os }}-\${{ github.run_id }}-\${{ github.run_attempt }}`;
export const TIMINGS_RESTORE_PREFIX = `test-timings-v1-\${{ runner.os }}-`;
/** The job that pins a run's snapshot, and the best-effort timing upload step. */
export const PIN_JOB = "pin-timings";
export const TIMINGS_UPLOAD_STEP =
  "Upload shard timings for main cache refresh";
/** The pin job step that keeps an earlier attempt's timing decision. */
export const PIN_DECISION_STEP = "Keep an earlier attempt's timing decision";
/** The suite step that fails a sharded test leg of a re-run whose pin did not succeed. */
export const PIN_RERUN_STEP =
  "Fail a re-run that cannot confirm the pinned timings";
/** Days the pin artifact is kept: GitHub allows a re-run for 30 days. */
export const PIN_RETENTION_DAYS = 30;

/** The pin job result a suite leg requires before it reads the pinned snapshot. */
export const PIN_READY = `needs.${PIN_JOB}.result == 'success'`;

/** A re-run whose pin job did not succeed: it cannot confirm the first attempt's split. */
export const PIN_RERUN_UNCONFIRMED = `github.run_attempt != 1 && needs.${PIN_JOB}.result != 'success'`;

/** The per-job leg prefix on the pin result gate and the timing input. */
const PIN_LEG: Readonly<Record<string, string>> = {
  "gates.yml gate-set": "matrix.part == 'tests' && ",
  "nightly.yml platform-gates": "matrix.part != 'checks' && ",
};

/** The download condition each suite job gates its pinned snapshot on. */
export const PIN_DOWNLOAD_IF: Readonly<Record<string, string>> =
  Object.fromEntries(
    [
      "gates.yml gate-set",
      "gates.yml drive-pr-suite",
      "nightly.yml platform-gates",
      "nightly.yml drive-pr-suite",
      "nightly.yml drive-pr-suite-windows",
    ].map((key) => [key, `\${{ ${PIN_LEG[key] ?? ""}${PIN_READY} }}`]),
  );

/** The guard condition that fails each sharded test leg of a re-run whose pin did not succeed. */
export const PIN_RERUN_IF: Readonly<Record<string, string>> = {
  "gates.yml gate-set": `\${{ !cancelled() && matrix.part == 'tests' && ${PIN_RERUN_UNCONFIRMED} }}`,
  "gates.yml drive-pr-suite": `\${{ !cancelled() && ${PIN_RERUN_UNCONFIRMED} }}`,
  "nightly.yml platform-gates": `\${{ !cancelled() && matrix.part == 'tests' && ${PIN_RERUN_UNCONFIRMED} }}`,
  "nightly.yml drive-pr-suite": `\${{ !cancelled() && ${PIN_RERUN_UNCONFIRMED} }}`,
  "nightly.yml drive-pr-suite-windows": `\${{ !cancelled() && ${PIN_RERUN_UNCONFIRMED} }}`,
};

/**
 * The one download that may fail without skipping its job's later steps: the
 * macOS nightly row runs its checks and every test file in one job, so a
 * failed download there falls back to the default split and never skips the
 * checks. Every other download is mandatory.
 */
export const PIN_DOWNLOAD_OPTIONAL: Readonly<Record<string, string>> = {
  "nightly.yml platform-gates": `\${{ !matrix.part }}`,
};

/**
 * The one timing input and output a sharded suite step sets, per workflow and
 * job: every filename, leg condition and index is the one that job's matrix
 * reads, and only `main` passes write an output. Every test leg sets the
 * pinned snapshot path only when the pin job succeeded; when it failed, the
 * empty input falls back to the default split together.
 */
const timingsInput = (leg = "") =>
  `\${{ ${leg}${PIN_READY} && format('{0}/test-timings/timings.json', runner.temp) || '' }}`;
const TIMINGS_INPUT = timingsInput();
const GATE_SET_TIMINGS_INPUT = timingsInput("matrix.part == 'tests' && ");
const NIGHTLY_TIMINGS_INPUT = timingsInput("matrix.part != 'checks' && ");
const output = (main: string, file: string, args: string, leg = "") =>
  `\${{ ${main} && ${leg}format('{0}/test-timings-out/${file}', runner.temp, ${args}) || '' }}`;
const PR_OUTPUT = `github.event_name == 'push' && github.ref == 'refs/heads/main'`;
const MAIN_OUTPUT = `github.ref == 'refs/heads/main'`;

const GATE_SET_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: GATE_SET_TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    PR_OUTPUT,
    "gate-set-{1}-{2}.json",
    "strategy.job-index, github.run_attempt",
    "matrix.part == 'tests' && ",
  ),
};
const PR_DRIVE_PR_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    PR_OUTPUT,
    "drive-pr-{1}-{2}.json",
    "matrix.shard, github.run_attempt",
  ),
};
const NIGHTLY_GATE_SET_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: NIGHTLY_TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    MAIN_OUTPUT,
    "{1}-gate-set-{2}-{3}.json",
    "matrix.os, strategy.job-index, github.run_attempt",
    "matrix.part != 'checks' && ",
  ),
};
const NIGHTLY_DRIVE_PR_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    MAIN_OUTPUT,
    "macos-drive-pr-{1}-{2}.json",
    "matrix.shard, github.run_attempt",
  ),
};
const NIGHTLY_WINDOWS_DRIVE_PR_TIMINGS: TimingEnv = {
  JIG_TEST_TIMINGS: TIMINGS_INPUT,
  JIG_TEST_TIMINGS_OUT: output(
    MAIN_OUTPUT,
    "windows-drive-pr-{1}-{2}.json",
    "matrix.shard, github.run_attempt",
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

// On pull requests the drive-pr and dashboard-browser suites run when their
// area is affected, the CI hold is off and the event is not another label's;
// the drive-pr suite runs after the jobs that resolve the areas and pin the
// run's timing snapshot, and the dashboard browser suite after the areas.
// Every night the drive-pr suite runs after the pin and the dashboard
// browser suite unconditionally. A failed pin does not skip either: the
// timing setup is optional, so the checks leg runs without it and every test
// leg reads the pin job's result to fall back to the default split
// together. The website's suite runs in the gate-set job, which runs
// whenever the hold is off and the event is not another label's, as a step
// selected by the website area and run in the one matrix leg that takes the
// checks part, so no other leg repeats it.
export const DRIVE_PR_AREA = `contains(needs.areas.outputs.areas, '"drive-pr"')`;
const DASHBOARD_BROWSER_AREA = `contains(needs.areas.outputs.areas, '"dashboard-browser"')`;
const NOT_HELD = `!contains(github.event.pull_request.labels.*.name, 'ci:hold')`;
const NOT_A_MIRROR = `!(github.event.label.name && github.event.label.name != 'ci:hold')`;
export const PR_SUITE = {
  needs: ["areas", PIN_JOB],
  if: `\${{ !cancelled() && needs.areas.result == 'success' && ${DRIVE_PR_AREA} && ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
  timings: PR_DRIVE_PR_TIMINGS,
} satisfies SuiteContract & {
  needs: string[];
  if: string;
  timings: TimingEnv;
};
const PR_DASHBOARD_BROWSER_SUITE: SuiteContract = {
  needs: "areas",
  if: `\${{ ${DASHBOARD_BROWSER_AREA} && ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
  stepEnv: {
    JIG_REQUIRE_BROWSER: /^1$/,
    JIG_TEST_CHROMIUM: /^\/opt\/google\/chrome\/chrome$/,
  },
};
// The gate-set job's legs are the matrix the change-area resolution writes
// (scripts/area-validation.ts), which always holds the checks leg.
export const GATE_SET_MATRIX = `\${{ fromJSON(needs.areas.outputs.matrix) }}`;
export const WEBSITE_STEP = `\${{ !cancelled() && contains(needs.areas.outputs.areas, '"website"') && matrix.part == 'checks' }}`;
export const PR_WEBSITE_SUITE: SuiteContract = {
  needs: ["areas", PIN_JOB],
  if: `\${{ !cancelled() && needs.areas.result == 'success' && ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
  stepIf: WEBSITE_STEP,
};
/** The nightly suite jobs run even when the pin leg failed, falling back together. */
export const NIGHTLY_SUITE_IF = `\${{ !cancelled() }}`;

export type WorkflowContract = SuiteContract & { on: unknown };

/** A job's strategy, as the nightly matrix jobs name their platform rows. */
export type MatrixJob = {
  strategy?: { matrix?: { include?: unknown } };
};

/**
 * The platforms a nightly matrix job names, in sorted order: one row each,
 * with `os` and its matching `runner` and no other key, and none when a row
 * is malformed.
 */
export function nightlyMatrixPlatforms(job: MatrixJob): string[] {
  const include = job.strategy?.matrix?.include;
  if (!Array.isArray(include)) return [];
  const rows = include as Record<string, unknown>[];
  const valid = rows.every(
    (row) =>
      typeof row === "object" &&
      row !== null &&
      !Array.isArray(row) &&
      Object.keys(row).length === 2 &&
      typeof row.os === "string" &&
      row.runner === `${row.os}-latest`,
  );
  return valid
    ? rows.map((row) => String(row.os)).sort((a, b) => a.localeCompare(b))
    : [];
}

/**
 * The job that runs a separate suite and the contract it runs it under. On
 * pull requests the website's suite runs as steps of the gate job itself.
 */
export function suiteRunner(
  workflow: string,
  gateJob: string,
  suite: string,
  on: unknown,
): [string, WorkflowContract] {
  if (suite === "website/**")
    return workflow === "gates.yml"
      ? [gateJob, { ...PR_WEBSITE_SUITE, on }]
      : ["website", { on, nightly: true }];
  if (suite === "dashboard/browser/**")
    return workflow === "gates.yml"
      ? ["dashboard-browser-suite", { ...PR_DASHBOARD_BROWSER_SUITE, on }]
      : [
          "dashboard-browser-suite",
          { on, nightly: true, stepEnv: { JIG_REQUIRE_BROWSER: /^1$/ } },
        ];
  return workflow === "gates.yml"
    ? ["drive-pr-suite", { ...PR_SUITE, on }]
    : ["drive-pr-suite", suiteContract(workflow, "drive-pr-suite", on)];
}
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
  if (job === "dashboard-browser-suite")
    return {
      on,
      nightly: true,
      stepEnv: { JIG_REQUIRE_BROWSER: /^1$/ },
    };
  const timings =
    job === "drive-pr-suite-windows"
      ? NIGHTLY_WINDOWS_DRIVE_PR_TIMINGS
      : NIGHTLY_DRIVE_PR_TIMINGS;
  return { on, nightly: true, if: NIGHTLY_SUITE_IF, needs: PIN_JOB, timings };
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
// Main-only failure recording for the selection audit (scripts/selection-audit/):
// writes failed test names on push to main and never alters a suite's exit status.
// Only a non-nightly step may set either; a nightly step's push expression never
// fires. The producer is the job's own readable name, so a record is attributed
// to the matrix leg that wrote it.
const AUDIT_STEP_ENV: Record<string, RegExp> = {
  JIG_SELECTION_AUDIT_RESULTS:
    /^\$\{\{ github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && format\('\{0\}\/selection-audit-results', runner\.temp\) \|\| '' \}\}$/,
  JIG_SELECTION_AUDIT_PRODUCER:
    /^(?:drive-pr suite \(linux, \$\{\{ matrix\.shard \}\}\/4\)|gates \(linux, \$\{\{ matrix\.part \}\}\$\{\{ matrix\.shard && format\(' \{0\}', matrix\.shard\) \|\| '' \}\}\)|dashboard browser suite \(linux\)|formal proofs \(linux\)|packages \(linux\))$/,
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

function timingEntries(
  record: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).filter(([name]) => isTimingsEnv(name)),
  );
}

function timingEntriesAllowed(
  record: Record<string, unknown>,
  scope: "job" | "step",
  timings?: TimingEnv,
): boolean {
  if (scope !== "step") return true;
  const actual = timingEntries(record);
  return timings === undefined
    ? Object.keys(actual).length === 0
    : sameEnv(actual, timings);
}

function requiredExtraAllowed(
  record: Record<string, unknown>,
  extra: Record<string, RegExp>,
): boolean {
  return Object.keys(extra).every(
    (name) =>
      typeof record[name] === "string" && extra[name]?.test(record[name]),
  );
}

function baseEnv(
  scope: "job" | "step",
  nightly: boolean,
): Record<string, RegExp> {
  if (nightly) return NIGHTLY_ENV[scope];
  return scope === "step" ? AUDIT_STEP_ENV : {};
}

function entriesAllowed(
  record: Record<string, unknown>,
  scope: "job" | "step",
  nightly: boolean,
  timings: TimingEnv | undefined,
  extra: Record<string, RegExp>,
): boolean {
  const allowed: Record<string, RegExp> = {
    ...baseEnv(scope, nightly),
    ...extra,
  };
  return Object.entries(record).every(([name, value]) => {
    if (scope === "step" && isTimingsEnv(name)) return timings !== undefined;
    const shape = allowed[name];
    return (
      shape !== undefined && typeof value === "string" && shape.test(value)
    );
  });
}

export function nightlyEnvAllowed(
  env: unknown,
  scope: "job" | "step",
  nightly = false,
  timings?: TimingEnv,
  extra: Record<string, RegExp> = {},
): boolean {
  if (env === undefined)
    return (
      Object.keys(extra).length === 0 &&
      (scope === "job" || timings === undefined)
    );
  if (typeof env !== "object" || env === null || Array.isArray(env))
    return false;
  const record = env as Record<string, unknown>;
  return (
    timingEntriesAllowed(record, scope, timings) &&
    requiredExtraAllowed(record, extra) &&
    entriesAllowed(record, scope, nightly, timings, extra)
  );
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
