// What gates.yml and nightly.yml must hold for the separate suites to run, which
// gates-workflow-contract.test.ts compares them with.
import { isRecord } from "../lib/record.ts";

export type SuiteContract = {
  if?: string;
  needs?: string;
  stepIf?: string;
  /** Additional step env variables allowed (and required to match) beyond nightly baseline env. */
  stepEnv?: Record<string, RegExp>;
  /**
   * Steps that must run unconditionally before the suite's step, each by its
   * exact name and command, so a job cannot lose its setup and still count.
   */
  setup?: readonly { name: string; run: RegExp }[];
  /** The runner the job must name, where the suite needs one platform. */
  runsOn?: string;
  /** Whether the suite may set the nightly's baseline environment: only a nightly contract does. */
  nightly?: boolean;
};

// On pull requests the drive-pr and procedures suites run when their area is
// affected, the CI hold is off and the event is not another label's, after the
// job that resolves the areas; every night they run unconditionally, the
// drive-pr suite after the job that picks its test timings.
// The procedures suite's confined checks need bubblewrap's user-namespace
// profile and a user service manager started before any test runs, so its
// pull-request job must also run the exact setup step ahead of the suite.
// The website's suite runs in the gate-set job, which runs whenever the hold
// is off and the event is not another label's, as a step selected by the
// website area and run in the one matrix leg that takes the checks part, so
// no other leg repeats it.
export const DRIVE_PR_AREA = `contains(needs.areas.outputs.areas, '"drive-pr"')`;
const PROCEDURES_AREA = `contains(needs.areas.outputs.areas, '"tools-procedures"')`;
const NOT_HELD = `!contains(github.event.pull_request.labels.*.name, 'ci:hold')`;
const NOT_A_MIRROR = `!(github.event.label.name && github.event.label.name != 'ci:hold')`;
export const PR_SUITE: SuiteContract = {
  needs: "areas",
  if: `\${{ ${DRIVE_PR_AREA} && ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
};
const CONFINEMENT_SETUP_RUN =
  /^set -euo pipefail\nbash \.github\/scripts\/allow-bubblewrap-userns\.sh\nuid=\$\(id -u\)\nsudo loginctl enable-linger "\$\(id -un\)"\nsudo systemctl start "user@\$uid\.service"\n\{\n {2}echo "XDG_RUNTIME_DIR=\/run\/user\/\$uid"\n {2}echo "DBUS_SESSION_BUS_ADDRESS=unix:path=\/run\/user\/\$uid\/bus"\n\} >> "\$GITHUB_ENV"\n?$/;
const PR_PROCEDURES_SUITE: SuiteContract = {
  needs: "areas",
  if: `\${{ ${PROCEDURES_AREA} && ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
  setup: [{ name: "Allow confined checks", run: CONFINEMENT_SETUP_RUN }],
  stepEnv: { JIG_REQUIRE_CONFINEMENT: /^1$/ },
  runsOn: "ubuntu-latest",
};
// The gate-set job's legs are the matrix the change-area resolution writes
// (scripts/area-validation.ts), which always holds the checks leg.
export const GATE_SET_MATRIX = `\${{ fromJSON(needs.areas.outputs.matrix) }}`;
export const WEBSITE_STEP = `\${{ !cancelled() && contains(needs.areas.outputs.areas, '"website"') && matrix.part == 'checks' }}`;
/** The nightly job that picks the test timings, which every sharded suite waits for. */
export const NIGHTLY_TIMINGS_JOB = "test-timings";
const PR_WEBSITE_SUITE: SuiteContract = {
  needs: "areas",
  if: `\${{ ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
  stepIf: WEBSITE_STEP,
};

export type WorkflowContract = SuiteContract & { on: unknown };

/** Whether `job` runs on the runner `contract` requires, where it names one. */
export function runnerAllowed(
  job: Record<string, unknown>,
  contract: SuiteContract,
): boolean {
  return contract.runsOn === undefined || job["runs-on"] === contract.runsOn;
}

/** A job's strategy, as the nightly matrix jobs name their platform rows. */
export type MatrixJob = {
  strategy?: { matrix?: unknown };
};

/**
 * The platforms a nightly matrix job names, in sorted order: one row each,
 * with `os` and its matching `runner` and no other key, and none when a row
 * is malformed.
 */
export function nightlyMatrixPlatforms(job: MatrixJob): string[] {
  const matrix = job.strategy?.matrix;
  const include = isRecord(matrix) ? matrix.include : undefined;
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
  if (suite === "tools/procedures/**")
    return workflow === "gates.yml"
      ? ["procedures-suite", { ...PR_PROCEDURES_SUITE, on }]
      : ["procedures-suite", { on, nightly: true, runsOn: "macos-latest" }];
  return workflow === "gates.yml"
    ? ["drive-pr-suite", { ...PR_SUITE, on }]
    : ["drive-pr-suite", { on, nightly: true, needs: NIGHTLY_TIMINGS_JOB }];
}
// Pull requests list the hold label's events beside the default types.
export const PR_TRIGGERS = {
  pull_request: {
    types: ["opened", "synchronize", "reopened", "labeled", "unlabeled"],
  },
  push: { branches: ["main", "hub-1.0"] },
};
export const NIGHTLY_TRIGGERS = {
  schedule: [{ cron: "17 3 * * *" }],
  workflow_dispatch: null,
};

// The nightly's known-failure baseline (scripts/nightly/invocation.ts) is the
// one environment a suite's job and step may set, since it decides which
// failures fail the suite: the job names itself, and the step names the
// baseline `bun run gates` checks (scripts/check-nightly-baseline.ts) and a
// folder for its results. Any other variable, or another baseline file, does
// not count, and a contract that is not the nightly's (`nightly` unset) takes
// none of them, since a pull request's suite must not be able to excuse its
// own failures.
const NIGHTLY_ENV: Record<"job" | "step", Record<string, RegExp>> = {
  job: { JIG_NIGHTLY_JOB: /^[^\n]+$/ },
  step: {
    JIG_NIGHTLY_BASELINE: /^\.config\/nightly-baseline\.yaml$/,
    JIG_NIGHTLY_RESULTS: /^\$\{\{ runner\.temp \}\}\/nightly-results$/,
    // Which files a shard runs follows the timings, so they may only be the
    // ones every leg of the run reads; the report's copy changes nothing.
    // scripts/test-timings-workflow.test.ts holds each sharded leg to them.
    JIG_TEST_TIMINGS:
      /^\$\{\{ needs\.test-timings\.outputs\.artifact && format\('\{0\}\/test-timings\/(?:macos|windows)\.json', runner\.temp\) \|\| '' \}\}$/,
    JIG_TEST_JUNIT_COPY:
      /^\$\{\{ runner\.temp \}\}\/nightly-results\/timings\/(?:macos|windows)\/drive-pr-\$\{\{ matrix\.shard \}\}\.xml$/,
  },
};
// Failure recording for the selection audit (scripts/selection-audit/) and the
// slow runner note (scripts/slow-runner/): writes failed test names on a pull
// request and a push to main, and never alters a suite's exit status. Only a
// non-nightly step may set either; the expression never fires in a nightly.
// The producer is the job's own readable name, so a record is attributed to
// the matrix leg that wrote it. The test timings and the report's copy are as
// in the nightly's allowlist above.
const PR_STEP_ENV: Record<string, RegExp> = {
  JIG_TEST_TIMINGS:
    /^\$\{\{ needs\.areas\.outputs\.test_timings && format\('\{0\}\/test-timings\/linux\.json', runner\.temp\) \|\| '' \}\}$/,
  JIG_TEST_JUNIT_COPY: /^\$\{\{ runner\.temp \}\}\/test-report\.xml$/,
  JIG_SELECTION_AUDIT_RESULTS:
    /^\$\{\{ \(github\.event_name == 'pull_request' \|\| github\.ref == 'refs\/heads\/main'\) && format\('\{0\}\/selection-audit-results', runner\.temp\) \|\| '' \}\}$/,
  JIG_SELECTION_AUDIT_PRODUCER:
    /^(?:drive-pr suite \(linux, \$\{\{ matrix\.shard \}\}\/4\)|gates \(linux, \$\{\{ matrix\.part \}\}\$\{\{ matrix\.shard && format\(' \{0\}', matrix\.shard\) \|\| '' \}\}\)|formal proofs \(linux\)|procedures suite \(linux\)|packages \(linux, \$\{\{ matrix\.shard \}\}\))$/,
};
export function nightlyEnvAllowed(
  env: unknown,
  scope: "job" | "step",
  nightly = false,
  extra: Record<string, RegExp> = {},
): boolean {
  const requiredKeys = Object.keys(extra);
  if (env === undefined) return requiredKeys.length === 0;
  if (typeof env !== "object" || env === null || Array.isArray(env))
    return false;
  const record = env as Record<string, unknown>;
  const base: Record<string, RegExp> =
    scope === "job"
      ? nightly
        ? NIGHTLY_ENV.job
        : {}
      : nightly
        ? NIGHTLY_ENV.step
        : PR_STEP_ENV;
  const allowed = { ...base, ...extra };
  if (Object.keys(allowed).length === 0)
    return Object.keys(record).length === 0;
  return (
    requiredKeys.every(
      (name) =>
        typeof record[name] === "string" && extra[name]?.test(record[name]),
    ) &&
    Object.entries(record).every(([name, value]) => {
      const shape = allowed[name];
      return (
        shape !== undefined && typeof value === "string" && shape.test(value)
      );
    })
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
