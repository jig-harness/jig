// What gates.yml and nightly.yml must hold for the separate suites to run, which
// gates.test.ts compares them with.
export type SuiteContract = {
  if?: string;
  needs?: string;
  stepIf?: string;
  /** Additional step env variables allowed (and required to match) beyond nightly baseline env. */
  stepEnv?: Record<string, RegExp>;
  /** The runner the job must name, where the suite needs one platform. */
  runsOn?: string;
  /** Whether the suite may set the nightly's baseline environment: only a nightly contract does. */
  nightly?: boolean;
};

// On pull requests the drive-pr suite runs when its area is affected, the CI
// hold is off and the event is not another label's, after the job that
// resolves the areas; every night it runs unconditionally. The website's suite
// runs in the gate-set job, which runs whenever the hold is off and the event
// is not another label's, as a step selected by the website area and run in
// the one matrix leg that takes the checks part, so no other leg repeats it.
export const DRIVE_PR_AREA = `contains(needs.areas.outputs.areas, '"drive-pr"')`;
const PROCEDURES_AREA = `contains(needs.areas.outputs.areas, '"tools-procedures"')`;
const NOT_HELD = `!contains(github.event.pull_request.labels.*.name, 'ci:hold')`;
const NOT_A_MIRROR = `!(github.event.label.name && github.event.label.name != 'ci:hold')`;
export const PR_SUITE: SuiteContract = {
  needs: "areas",
  if: `\${{ ${DRIVE_PR_AREA} && ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
};
const PR_PROCEDURES_SUITE: SuiteContract = {
  needs: "areas",
  if: `\${{ ${PROCEDURES_AREA} && ${NOT_HELD} && ${NOT_A_MIRROR} }}`,
  stepEnv: { JIG_REQUIRE_CONFINEMENT: /^1$/ },
  runsOn: "ubuntu-latest",
};
// The gate-set job's legs are the matrix the change-area resolution writes
// (scripts/area-validation.ts), which always holds the checks leg.
export const GATE_SET_MATRIX = `\${{ fromJSON(needs.areas.outputs.matrix) }}`;
export const WEBSITE_STEP = `\${{ !cancelled() && contains(needs.areas.outputs.areas, '"website"') && matrix.part == 'checks' }}`;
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
    : ["drive-pr-suite", { on, nightly: true }];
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
  },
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
  const allowed = nightly ? { ...NIGHTLY_ENV[scope], ...extra } : extra;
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
