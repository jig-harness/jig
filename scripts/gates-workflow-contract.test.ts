import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../lib/record.ts";
import { load } from "../lib/vendor/js-yaml.mjs";
import {
  DRIVE_PR_AREA,
  GATE_SET_MATRIX,
  NIGHTLY_TRIGGERS,
  nightlyEnvAllowed,
  nightlyMatrixPlatforms,
  PR_SUITE,
  PR_TRIGGERS,
  runnerAllowed,
  runsEveryShard,
  type SuiteContract,
  suiteRunner,
  WEBSITE_STEP,
  type WorkflowContract,
} from "./gates-workflow-contract.ts";

const root = join(import.meta.dir, "..");

const workflowOn = (name: string): Record<string, unknown> => {
  const text = readFileSync(
    join(import.meta.dir, "..", ".github/workflows", name),
    "utf8",
  );
  return (load(text) as { on: Record<string, unknown> }).on;
};

const RESULTS = `\${{ runner.temp }}/nightly-results`;
const AUDIT_RESULTS = `\${{ (github.event_name == 'pull_request' || github.ref == 'refs/heads/main') && format('{0}/selection-audit-results', runner.temp) || '' }}`;
const DRIVE_PR_PRODUCER = `drive-pr suite (linux, \${{ matrix.shard }}/4)`;
const GATE_SET_PRODUCER = `gates (linux, \${{ matrix.part }}\${{ matrix.shard && format(' {0}', matrix.shard) || '' }})`;

test("a suite's job and step may set only the nightly's baseline variables, naming the checked baseline", () => {
  expect(nightlyEnvAllowed(undefined, "job", true)).toBe(true);
  expect(
    nightlyEnvAllowed({ JIG_NIGHTLY_JOB: "website (macos)" }, "job", true),
  ).toBe(true);
  expect(
    nightlyEnvAllowed(
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
      true,
    ),
  ).toBe(true);
  for (const [env, scope] of [
    [{ JIG_NIGHTLY_JOB: "x", CI: "false" }, "job"],
    [{ JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml" }, "job"],
    [{ JIG_NIGHTLY_BASELINE: "everything-known.yaml" }, "step"],
    [{ JIG_NIGHTLY_RESULTS: RESULTS, BUN_OPTIONS: "--bail" }, "step"],
    [{ JIG_NIGHTLY_RESULTS: 1 }, "step"],
    ["JIG_NIGHTLY_JOB=x", "job"],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, true)).toBe(false);
});

test("a contract that is not the nightly's takes no nightly variable", () => {
  expect(nightlyEnvAllowed(undefined, "step", false)).toBe(true);
  for (const [env, scope] of [
    [{ JIG_NIGHTLY_JOB: "x" }, "job"],
    [
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
    ],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, false)).toBe(false);
});

test("the POSIX-only procedures suite must run on Linux per change and on macOS nightly", () => {
  for (const [workflow, gateJob, on, runner, other] of [
    ["gates.yml", "gate-set", PR_TRIGGERS, "ubuntu-latest", "macos-latest"],
    [
      "nightly.yml",
      "platform-gates",
      NIGHTLY_TRIGGERS,
      "macos-latest",
      "ubuntu-latest",
    ],
  ] as const) {
    const [job, contract] = suiteRunner(
      workflow,
      gateJob,
      "tools/procedures/**",
      on,
    );
    expect(job).toBe("procedures-suite");
    expect(runnerAllowed({ "runs-on": runner }, contract)).toBe(true);
    expect(runnerAllowed({ "runs-on": other }, contract)).toBe(false);
    expect(runnerAllowed({}, contract)).toBe(false);
  }
  // A suite that runs on any platform names no runner.
  const [, drive] = suiteRunner(
    "nightly.yml",
    "platform-gates",
    "tools/drive-pr/**",
    NIGHTLY_TRIGGERS,
  );
  expect(runnerAllowed({ "runs-on": "windows-latest" }, drive)).toBe(true);
});

test("a non-nightly step may set only the failure-record results variable, exactly", () => {
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS },
      "step",
      false,
    ),
  ).toBe(true);
  for (const [env, scope] of [
    [{ JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS }, "job"],
    [{ JIG_SELECTION_AUDIT_RESULTS: "results" }, "step"],
    [{ JIG_SELECTION_AUDIT_RESULTS: RESULTS }, "step"],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS:
          "github.event_name == 'pull_request' || github.ref == 'refs/heads/main'",
      },
      "step",
    ],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS: `\${{ (github.event_name == 'pull_request' || github.ref == 'refs/heads/main') && format('{0}/selection-audit-results', runner.temp) }}`,
      },
      "step",
    ],
    [{ JIG_NIGHTLY_RESULTS: RESULTS }, "step"],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
    ],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, false)).toBe(false);
});

test("a non-nightly step may attribute audit records only to its own job leg name", () => {
  expect(
    nightlyEnvAllowed(
      {
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
        JIG_SELECTION_AUDIT_PRODUCER: DRIVE_PR_PRODUCER,
      },
      "step",
      false,
    ),
  ).toBe(true);
  for (const producer of [
    GATE_SET_PRODUCER,
    `formal proofs (linux, \${{ matrix.part }})`,
    `packages (linux, \${{ matrix.shard }})`,
  ] as const)
    expect(
      nightlyEnvAllowed(
        { JIG_SELECTION_AUDIT_PRODUCER: producer },
        "step",
        false,
      ),
    ).toBe(true);
  for (const value of [
    "gate-set",
    "gates (linux, checks)",
    "gates (linux, tests, 1)",
    "drive-pr suite (linux, 1/4)",
    "formal proofs (linux)",
    "formal proofs (linux, lean)",
    `drive-pr suite (linux, \${{ matrix.shard }}/3)`,
    "",
    1,
  ] as const)
    expect(
      nightlyEnvAllowed({ JIG_SELECTION_AUDIT_PRODUCER: value }, "step", false),
    ).toBe(false);
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_PRODUCER: DRIVE_PR_PRODUCER },
      "job",
      false,
    ),
  ).toBe(false);
});

test("a nightly step does not accept the failure-record results expression", () => {
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS },
      "step",
      true,
    ),
  ).toBe(false);
  expect(
    nightlyEnvAllowed(
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
      },
      "step",
      true,
    ),
  ).toBe(false);
});

test("a nightly matrix job names each platform with its matching runner and no other key", () => {
  const job = (include: unknown) => ({ strategy: { matrix: { include } } });
  expect(
    nightlyMatrixPlatforms(
      job([
        { os: "windows", runner: "windows-latest" },
        { os: "macos", runner: "macos-latest" },
      ]),
    ),
  ).toEqual(["macos", "windows"]);
  expect(
    nightlyMatrixPlatforms(job([{ os: "macos", runner: "macos-latest" }])),
  ).toEqual(["macos"]);
  for (const include of [
    undefined,
    "macos",
    [null],
    [{ os: "macos" }],
    [{ os: "macos", runner: "windows-latest" }],
    [{ os: "macos", runner: "macos-latest", extra: true }],
    [{ os: 1, runner: "1-latest" }],
    [{ os: "macos", runner: "macos-latest" }, null],
    [
      { os: "macos", runner: "macos-latest" },
      { os: "windows", runner: "windows-latest" },
      { os: "macos" },
    ],
  ])
    expect(nightlyMatrixPlatforms(job(include))).toEqual([]);
});

test("the gates workflow's push trigger is the contract's: main and the program branch hub-1.0", () => {
  expect(workflowOn("gates.yml").push).toEqual(PR_TRIGGERS.push);
});

interface SiteJob {
  if?: string;
  needs?: string;
  steps?: { run?: string; env?: Record<string, string> }[];
}

/** The version each step of a job that builds the site builds it for. */
const siteBuilds = (job: SiteJob | undefined): (string | undefined)[] =>
  (job?.steps ?? [])
    .filter(({ run }) => /\bbun run build\b/.test(run ?? ""))
    .map(({ env }) => env?.JIG_SITE_VERSION);

// A pull request must not fail because of what stable carries.
test("the gates build the site from the change's own documents, then for the oldest version", () => {
  const { jobs } = load(
    readFileSync(
      join(import.meta.dir, "../.github/workflows/gates.yml"),
      "utf8",
    ),
  ) as { jobs: Record<string, SiteJob> };
  expect(Object.values(jobs).flatMap(siteBuilds)).toEqual([
    undefined,
    "oldest",
  ]);
  // Both run for each change of the website area, whichever of its files changed.
  const build = expect.objectContaining({
    if: WEBSITE_STEP,
    "working-directory": "website",
    run: "bun run build",
  });
  const steps = (jobs["gate-set"]?.steps ?? []).filter(({ run }) =>
    /\bbun run build\b/.test(run ?? ""),
  );
  expect(steps).toEqual([build, build]);
});

test("release, channels and website start for main alone, and no event starts a release while they are paused", () => {
  // The release job runs for a push alone, and the workflow has no push
  // trigger: the plugin that needs the standalone harness reaches no channel.
  // The tag jobs react to a finished gates run; its head branch filter is what
  // keeps a hub-1.0 run from planning a tag.
  const release = workflowOn("release.yml");
  expect(release).not.toHaveProperty("push");
  const { jobs } = load(
    readFileSync(
      join(import.meta.dir, "..", ".github/workflows/release.yml"),
      "utf8",
    ),
  ) as { jobs: Record<string, { if?: string; needs?: string }> };
  expect(jobs.release?.if).toBe(
    "github.event_name == 'push' && github.ref == 'refs/heads/main'",
  );
  expect(jobs.push?.needs).toBe("release");
  // The tag backstop stays: every six hours, and by hand from main.
  expect(release.schedule).toEqual([{ cron: "23 */6 * * *" }]);
  expect(jobs["tag-plan"]?.if).toContain("github.event_name == 'schedule'");
  expect(jobs["tag-plan"]?.if).toContain(
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
  );
  expect(release.workflow_run).toEqual({
    workflows: ["gates"],
    types: ["completed"],
    branches: ["main"],
  });
  expect(workflowOn("website.yml").push).toEqual({ branches: ["main"] });
  // The site describes the version on stable, so a promotion deploys it.
  expect(workflowOn("website.yml").workflow_run).toEqual({
    workflows: ["channels"],
    types: ["completed"],
    branches: ["main"],
  });
  const website = (
    load(
      readFileSync(
        join(import.meta.dir, "../.github/workflows/website.yml"),
        "utf8",
      ),
    ) as { jobs: Record<string, SiteJob> }
  ).jobs;
  expect(website["reject-ref"]?.if).toContain(
    "github.event.workflow_run.conclusion == 'success'",
  );
  expect(website.deploy?.needs).toBe("reject-ref");
  expect(siteBuilds(website.deploy)).toEqual(["stable"]);
  expect(Object.keys(workflowOn("channels.yml")).sort()).toEqual([
    "workflow_call",
    "workflow_dispatch",
  ]);
});

type SuiteJob = {
  env?: Record<string, string>;
  if?: string;
  needs?: string | string[];
  strategy?: { matrix?: unknown } & Record<string, unknown>;
  steps?: ({ name?: string; if?: string; run?: string } & Record<
    string,
    unknown
  >)[];
} & Record<string, unknown>;

// Whether a job runs and whether its failure reaches the run's result are set
// by its condition and its dependencies: a skipped dependency skips the job.
// A suite that runs as steps of a larger job carries its own step condition.

// A job counts as running a suite only when every key of its workflow, every
// key it carries, every key of its strategy and every key of the suite's step
// is on an allowlist — every scope whose settings a step inherits — and
// the keys that decide whether it runs hold exactly the values the workflow
// intends. An allowlist rather than a list of rejected keys, because each key
// GitHub adds or a workflow uses that this check does not know — a job- or
// step-level `continue-on-error`, a workflow- or job-level `defaults` shell,
// a `container`, an `env` a test runner reads (other than the nightly's
// baseline, nightlyEnvAllowed) — is one more way to keep the job green while
// the suite does not run or its failures are suppressed. The condition and the
// dependencies must equal the contract; the matrix may hold nothing but the
// shard list, so no include, exclude or extra dimension can change which jobs
// run. The suite's step carries a name and a command and nothing else (and
// the contract's step condition, exactly, where it has one), and its
// whole command must be one of two shapes: the suite's directory alone, or
// every shard of it. Any other text — an extra option such as a test-name
// filter, shell syntax, a fixed shard — does not count, because nothing
// proves it still runs every test in the directory. A sharded command must
// take its shard from the job's matrix, and the matrix must list every shard
// from 1 to the command's total. A step the contract names as setup must run
// before the suite's step, carry only its name and exact command — no
// condition or other key — and appear in the contract's order.
//
// Beyond a contract's setup steps, the check reads the workflow's settings,
// not what its commands do: an earlier step that puts another `bun` first on
// the PATH or deletes the suite's directory changes what the suite step runs
// without changing a key read here. Such a step is a deliberate edit to the
// workflow's commands, and review of the workflow catches it, as it does any
// other change to them.
const SUITE_WORKFLOW_KEYS = new Set([
  "name",
  // A run's name decides nothing about what the run runs.
  "run-name",
  "on",
  "permissions",
  "concurrency",
  "jobs",
]);
const SUITE_JOB_KEYS = new Set([
  "name",
  "env",
  "needs",
  "if",
  "strategy",
  "runs-on",
  "timeout-minutes",
  "steps",
]);
const SUITE_STRATEGY_KEYS = new Set(["fail-fast", "matrix"]);
const SUITE_STEP_KEYS = new Set(["name", "run", "env"]);
const SUITE_SETUP_STEP_KEYS = new Set(["name", "run"]);

const onlyKeys = (value: object, allowed: Set<string>) =>
  Object.keys(value).every((key) => allowed.has(key));

function suiteJobShapeAllowed(job: SuiteJob, contract: SuiteContract) {
  if (
    !onlyKeys(job, SUITE_JOB_KEYS) ||
    !nightlyEnvAllowed(job.env, "job", contract.nightly) ||
    !runnerAllowed(job, contract)
  )
    return false;
  if (job.if !== contract.if || job.needs !== contract.needs) return false;
  const strategy = job.strategy;
  if (strategy === undefined) return contract.stepIf === undefined;
  if (!onlyKeys(strategy, SUITE_STRATEGY_KEYS)) return false;
  const matrix = strategy.matrix;
  // The gate-set job's matrix is the one the change-area resolution writes,
  // which always holds the checks leg a step selected by `stepIf` runs in
  // (scripts/area-validation.test.ts).
  if (contract.stepIf !== undefined) return matrix === GATE_SET_MATRIX;
  return (
    matrix === undefined ||
    (isRecord(matrix) &&
      Object.keys(matrix).length === 1 &&
      ("shard" in matrix || "include" in matrix))
  );
}

/**
 * The `os` values a job's `matrix.include` runs on. The job runs on each row's
 * `runner`, not its `os`, so a row counts only when its runner names that
 * platform (`macos-latest` for `macos`).
 */
function matrixPlatforms(job: SuiteJob): string[] {
  const matrix = job.strategy?.matrix;
  const include = isRecord(matrix) ? matrix.include : undefined;
  if (!Array.isArray(include) || job["runs-on"] !== `\${{ matrix.runner }}`)
    return [];
  return include.flatMap((row: Record<string, unknown>) =>
    typeof row.os === "string" &&
    typeof row.runner === "string" &&
    row.runner.split("-").includes(row.os)
      ? [row.os]
      : [],
  );
}

function runsSuite(job: SuiteJob, dir: string, contract: SuiteContract = {}) {
  if (!suiteJobShapeAllowed(job, contract)) return false;
  const matrix = job.strategy?.matrix;
  const shards = isRecord(matrix) ? matrix.shard : undefined;
  const stepKeys =
    contract.stepIf === undefined
      ? SUITE_STEP_KEYS
      : new Set([...SUITE_STEP_KEYS, "if"]);
  const steps = job.steps ?? [];
  const suiteIndex = steps.findIndex(
    (step) =>
      onlyKeys(step, stepKeys) &&
      nightlyEnvAllowed(step.env, "step", contract.nightly, contract.stepEnv) &&
      step.if === contract.stepIf &&
      typeof step.run === "string" &&
      (step.run.trim() === `bun run test ./${dir}` ||
        runsEveryShard(step.run.trim(), dir, shards)),
  );
  if (suiteIndex < 0) return false;
  let from = 0;
  for (const required of contract.setup ?? []) {
    const index = steps.findIndex(
      (step, i) =>
        i >= from &&
        i < suiteIndex &&
        onlyKeys(step, SUITE_SETUP_STEP_KEYS) &&
        step.name === required.name &&
        typeof step.run === "string" &&
        required.run.test(step.run),
    );
    if (index < 0) return false;
    from = index + 1;
  }
  return true;
}

type SuiteWorkflow = { jobs?: Record<string, SuiteJob> } & Record<
  string,
  unknown
>;

// Whether a workflow runs at all is set by its triggers, so they must equal
// the workflow's intended ones exactly: a dropped schedule or a path filter
// on a pull request trigger stops the suite running with every job intact.
function workflowRunsSuite(
  workflow: SuiteWorkflow,
  job: string,
  dir: string,
  contract: WorkflowContract,
) {
  return (
    onlyKeys(workflow, SUITE_WORKFLOW_KEYS) &&
    Bun.deepEquals(workflow.on, contract.on, true) &&
    runsSuite(workflow.jobs?.[job] ?? {}, dir, contract)
  );
}

test("a suite counts as run only by an allowlisted job and command", async () => {
  const SEPARATE_SUITES = (await import("./gates.ts")).separateSuitesOf(root);
  for (const suite of SEPARATE_SUITES) {
    const dir = suite.replace(/\*\*$/, "");
    const sharded = `bun run test --shard=\${{ matrix.shard }}/4 ./${dir}`;
    const all = { strategy: { matrix: { shard: [1, 2, 3, 4] } } };
    expect(runsSuite({ steps: [{ run: `bun run test ./${dir}` }] }, dir)).toBe(
      true,
    );
    expect(runsSuite({ ...all, steps: [{ run: sharded }] }, dir)).toBe(true);
    for (const run of [
      `echo ./${dir}`,
      `bun run test ./scripts/ # ./${dir}`,
      `bun run test ./scripts/; echo ./${dir}`,
      `bun run test ./scripts/ && echo ./${dir}`,
      `bun run test ./scripts/\necho ./${dir}`,
      `bun run test "./scripts/" ./${dir}`,
      `bun run test --test-name-pattern=NOTHING ./${dir}`,
      `bun run test ./${dir} ./scripts/`,
      `bun run test --shard=1/4 ./${dir}`,
    ])
      expect(runsSuite({ ...all, steps: [{ run }] }, dir)).toBe(false);
    for (const shard of [[1], [1, 2, 3], [1, 2, 3, 3], [2, 3, 4, 5], "1"])
      expect(
        runsSuite(
          { strategy: { matrix: { shard } }, steps: [{ run: sharded }] },
          dir,
        ),
      ).toBe(false);
    expect(
      runsSuite({ ...all, steps: [{ if: "always()", run: sharded }] }, dir),
    ).toBe(false);
    // A job condition or dependencies other than the intended ones, or a
    // matrix that can drop or add combinations, does not count either.
    expect(
      runsSuite({ ...all, steps: [{ run: sharded }] }, dir, PR_SUITE),
    ).toBe(false);
    expect(
      runsSuite(
        { ...all, if: DRIVE_PR_AREA, steps: [{ run: sharded }] },
        dir,
        PR_SUITE,
      ),
    ).toBe(false);
    expect(
      runsSuite(
        { ...all, ...PR_SUITE, steps: [{ run: sharded }] },
        dir,
        PR_SUITE,
      ),
    ).toBe(true);
    for (const condition of ["false", `${DRIVE_PR_AREA} && false`])
      expect(
        runsSuite(
          { ...all, ...PR_SUITE, if: condition, steps: [{ run: sharded }] },
          dir,
          PR_SUITE,
        ),
      ).toBe(false);
    // A dependency that can be skipped skips the suite with it.
    for (const needs of ["skipped-job", ["areas", "skipped-job"], ["areas"]])
      expect(
        runsSuite(
          { ...all, ...PR_SUITE, needs, steps: [{ run: sharded }] },
          dir,
          PR_SUITE,
        ),
      ).toBe(false);
    expect(
      runsSuite(
        { ...all, needs: "skipped-job", steps: [{ run: sharded }] },
        dir,
      ),
    ).toBe(false);
    expect(
      runsSuite({ ...all, if: "false", steps: [{ run: sharded }] }, dir),
    ).toBe(false);
    for (const extra of [
      { exclude: [{ shard: 4 }] },
      { include: [{ shard: 5 }] },
      { os: ["linux"] },
    ])
      expect(
        runsSuite(
          {
            strategy: { matrix: { shard: [1, 2, 3, 4], ...extra } },
            steps: [{ run: sharded }],
          },
          dir,
        ),
      ).toBe(false);
    // Any key outside the allowlist does not count, whether on the job, its
    // strategy or the suite's step: each is a way to keep the job green while
    // the suite's failures are suppressed or it runs something else.
    for (const extra of [
      { "continue-on-error": true },
      { defaults: { run: { shell: "bash {0} || true" } } },
      { env: { BUN_OPTIONS: "--bail" } },
      { container: "alpine" },
    ])
      expect(
        runsSuite({ ...all, ...extra, steps: [{ run: sharded }] }, dir),
      ).toBe(false);
    expect(
      runsSuite(
        {
          strategy: { ...all.strategy, "max-parallel": 1, extra: true },
          steps: [{ run: sharded }],
        },
        dir,
      ),
    ).toBe(false);
    for (const extra of [
      { "continue-on-error": true },
      { shell: "bash {0} || true" },
      { env: { BUN_OPTIONS: "--bail" } },
      { "working-directory": "plugin" },
    ])
      expect(
        runsSuite({ ...all, steps: [{ ...extra, run: sharded }] }, dir),
      ).toBe(false);
    expect(
      runsSuite(
        {
          ...all,
          name: "suite",
          "runs-on": "linux",
          "timeout-minutes": 15,
          steps: [{ name: "Run the suite", run: sharded }],
        },
        dir,
      ),
    ).toBe(true);
  }
});

test("a suite's step condition counts only where the contract names it, and only that one", () => {
  const dir = "website/";
  const run = `bun run test ./${dir}`;
  const stepIf = WEBSITE_STEP;
  const strategy = { matrix: GATE_SET_MATRIX };
  const steps = [{ if: stepIf, run }];
  expect(runsSuite({ strategy, steps }, dir, { stepIf })).toBe(true);
  for (const invalid of [
    {},
    { strategy: {} },
    { strategy: { matrix: { shard: [1] } } },
    { strategy: { matrix: { include: [{ part: "tests" }] } } },
  ])
    expect(runsSuite({ ...invalid, steps }, dir, { stepIf })).toBe(false);
  expect(runsSuite({ strategy, steps }, dir)).toBe(false);
  for (const step of [
    { run },
    { if: "always()", run },
    { if: `${stepIf} || true`, run },
  ])
    expect(runsSuite({ strategy, steps: [step] }, dir, { stepIf })).toBe(false);
});

test("a suite's required setup runs before the suite, unconditionally, by its exact name and command", () => {
  const dir = "tools/procedures/";
  const run = `bun run test ./${dir}`;
  const required = { name: "Allow confined checks", run: /^prepare$/ };
  const setup = { name: "Allow confined checks", run: "prepare" };
  expect(
    runsSuite({ steps: [setup, { run }] }, dir, { setup: [required] }),
  ).toBe(true);
  // After the suite, absent, renamed, or given another command does not count.
  expect(
    runsSuite({ steps: [{ run }, setup] }, dir, { setup: [required] }),
  ).toBe(false);
  expect(runsSuite({ steps: [{ run }] }, dir, { setup: [required] })).toBe(
    false,
  );
  for (const step of [
    { ...setup, name: "Prepare" },
    { ...setup, run: "true" },
    { ...setup, if: "always()" },
    { ...setup, env: { PATH: "/tmp/bin" } },
    { ...setup, "continue-on-error": true },
    { ...setup, shell: "bash {0} || true" },
  ])
    expect(
      runsSuite({ steps: [step, { run }] }, dir, { setup: [required] }),
    ).toBe(false);
  // Several required setup steps keep the order the contract names.
  const ordered = [
    { name: "First", run: /^one$/ },
    { name: "Second", run: /^two$/ },
  ];
  const one = { name: "First", run: "one" };
  const two = { name: "Second", run: "two" };
  expect(
    runsSuite({ steps: [one, two, { run }] }, dir, { setup: ordered }),
  ).toBe(true);
  expect(
    runsSuite({ steps: [two, one, { run }] }, dir, { setup: ordered }),
  ).toBe(false);
});

// The same holds one scope up: a workflow-level setting reaches every step of
// every job.
test("a suite counts as run only in an allowlisted workflow", async () => {
  const SEPARATE_SUITES = (await import("./gates.ts")).separateSuitesOf(root);
  for (const suite of SEPARATE_SUITES) {
    const dir = suite.replace(/\*\*$/, "");
    const sharded = `bun run test --shard=\${{ matrix.shard }}/4 ./${dir}`;
    const all = { strategy: { matrix: { shard: [1, 2, 3, 4] } } };
    const workflow = {
      name: "nightly",
      on: NIGHTLY_TRIGGERS,
      permissions: { contents: "read" },
      concurrency: { group: "nightly", "cancel-in-progress": true },
      jobs: { suite: { ...all, steps: [{ run: sharded }] } },
    };
    const nightly = { on: NIGHTLY_TRIGGERS, nightly: true };
    expect(workflowRunsSuite(workflow, "suite", dir, nightly)).toBe(true);
    expect(workflowRunsSuite(workflow, "other", dir, nightly)).toBe(false);
    for (const extra of [
      { defaults: { run: { shell: 'bash -c "exit 0" {0}' } } },
      { env: { BASH_ENV: "/dev/null" } },
    ])
      expect(
        workflowRunsSuite({ ...workflow, ...extra }, "suite", dir, nightly),
      ).toBe(false);
    // Triggers other than the intended ones do not count: a nightly run
    // without its schedule, or a pull request trigger narrowed by paths.
    for (const [on, intended] of [
      [{ workflow_dispatch: null }, NIGHTLY_TRIGGERS],
      [{ ...NIGHTLY_TRIGGERS, schedule: [] }, NIGHTLY_TRIGGERS],
      [PR_TRIGGERS, NIGHTLY_TRIGGERS],
      [{ ...PR_TRIGGERS, pull_request: { paths: ["docs/**"] } }, PR_TRIGGERS],
      [{ pull_request: null }, PR_TRIGGERS],
    ] as const)
      expect(
        workflowRunsSuite({ ...workflow, on }, "suite", dir, { on: intended }),
      ).toBe(false);
    expect(
      workflowRunsSuite({ ...workflow, on: PR_TRIGGERS }, "suite", dir, {
        on: PR_TRIGGERS,
      }),
    ).toBe(true);
  }
});

/** Whether the gate job, or its step running the gate set, skips the separate suites. */
function skipsSeparate(job: SuiteJob | undefined, env: string): boolean {
  return (
    job?.env?.[env] === "1" ||
    (job?.steps ?? []).some(
      (step) =>
        step.run === "bun run gates" &&
        (step.env as Record<string, string> | undefined)?.[env] === "1",
    )
  );
}

// The catalog is one side of the separate suites and the workflows the
// other: marking another area's suite separate, with no job that runs it,
// fails the check below.
test("a suite the catalog marks separate without a CI job of its own fails the workflow check", async () => {
  const { load } = await import("js-yaml");
  const { separateSuites } = await import("./area-validation.ts");
  const { validDocument } = await import("./change-areas.ts");
  const doc = structuredClone(validDocument(root));
  const gc = doc.areas.gc;
  if (gc?.validation === undefined) throw new Error("no gc validation");
  gc.validation.separateSuite = true;
  const suites = separateSuites(doc);
  const tests = "tools/packages/harness/gc/";
  expect(suites).toContain(`${tests}**`);
  const workflow = load(
    readFileSync(join(root, ".github/workflows/gates.yml"), "utf8"),
  ) as SuiteWorkflow;
  const [job, contract] = suiteRunner(
    "gates.yml",
    "gate-set",
    `${tests}**`,
    PR_TRIGGERS,
  );
  expect(workflowRunsSuite(workflow, job, tests, contract)).toBe(false);
});

test("every suite the gate job leaves out runs in a CI job of its own or a selected step", async () => {
  const { separateSuitesOf, SKIP_SEPARATE_ENV } = await import("./gates.ts");
  const SEPARATE_SUITES = separateSuitesOf(root);
  const { load } = await import("js-yaml");
  const read = (name: string) =>
    load(
      readFileSync(join(root, ".github/workflows", name), "utf8"),
    ) as SuiteWorkflow & { jobs: Record<string, SuiteJob> };
  // Pull requests run the gate set on Linux; the nightly run covers macOS
  // and Windows. Each workflow's gate job leaves the separate suites to its
  // own suite jobs, or on pull requests the website's to its own steps.
  for (const [name, gateJob, on] of [
    ["gates.yml", "gate-set", PR_TRIGGERS],
    ["nightly.yml", "platform-gates", NIGHTLY_TRIGGERS],
  ] as const) {
    const workflow = read(name);
    expect(skipsSeparate(workflow.jobs[gateJob], SKIP_SEPARATE_ENV)).toBe(true);
    for (const suite of SEPARATE_SUITES) {
      const [job, suiteContract] = suiteRunner(name, gateJob, suite, on);
      expect(
        workflowRunsSuite(
          workflow,
          job,
          suite.replace(/\*\*$/, ""),
          suiteContract,
        ),
      ).toBe(true);
    }
  }
  // The pull-request procedures job loses its contract when its confinement
  // setup step is removed, even though the suite step is left intact.
  const gates = read("gates.yml");
  const [, proceduresContract] = suiteRunner(
    "gates.yml",
    "gate-set",
    "tools/procedures/**",
    PR_TRIGGERS,
  );
  const withoutConfinement = structuredClone(gates);
  const proceduresJob = withoutConfinement.jobs["procedures-suite"];
  if (!proceduresJob) throw new Error("gates.yml has no procedures-suite job");
  proceduresJob.steps = (proceduresJob.steps ?? []).filter(
    (step) => step.name !== "Allow confined checks",
  );
  expect(
    workflowRunsSuite(
      withoutConfinement,
      "procedures-suite",
      "tools/procedures/",
      proceduresContract,
    ),
  ).toBe(false);
  // The nightly run stands in for macOS and Windows, so a separate suite that
  // is not POSIX-only runs there on both: the website job's matrix holds a row
  // per platform, and the drive-pr suite has a job per platform.
  const { POSIX_ONLY_SUITES } = await import("./gates.ts");
  const nightly = read("nightly.yml");
  const nightlyMatrixJobs: Record<string, string> = {
    "website/**": "website",
  };
  for (const suite of SEPARATE_SUITES.filter(
    (s) => !POSIX_ONLY_SUITES.includes(s),
  )) {
    const matrixJob = nightlyMatrixJobs[suite];
    if (matrixJob !== undefined) {
      const job = nightly.jobs[matrixJob] ?? {};
      // Every row names a platform and its matching runner, and the job runs
      // on both platforms and no other row.
      expect(nightlyMatrixPlatforms(job)).toEqual(["macos", "windows"]);
      expect(matrixPlatforms(job).sort()).toEqual(["macos", "windows"]);
      continue;
    }
    const dir = suite.replace(/\*\*$/, "");
    for (const [job, platform] of [
      ["drive-pr-suite", "macos"],
      ["drive-pr-suite-windows", "windows"],
    ] as const) {
      expect(
        workflowRunsSuite(nightly, job, dir, {
          on: NIGHTLY_TRIGGERS,
          nightly: true,
        }),
      ).toBe(true);
      expect(nightly.jobs[job]?.["runs-on"]).toContain(platform);
    }
  }
  const { jobs } = read("gates.yml");
  expect(
    (jobs["drive-pr-suite"]?.steps ?? []).some((s) =>
      (s.run ?? "").includes("terminal-states-consistency.ts"),
    ),
  ).toBe(false);
  // Protocol exit-contract check stays in gate-set; `gates` waits for all separate jobs.
  expect(jobs.gates?.needs).toEqual([
    "areas",
    "gate-set",
    "drive-pr-suite",
    "procedures-suite",
    "formal-proofs",
    "packages",
    "mirror-runner",
  ]);
});

test("the workflow selects jobs by area names the change-area catalog defines", async () => {
  const { CATALOG, readCatalog } = await import("./change-areas.ts");
  const { load } = await import("js-yaml");
  const workflow = readFileSync(
    join(root, ".github/workflows/gates.yml"),
    "utf8",
  );
  const { areas } = readCatalog(join(root, CATALOG)) as {
    areas: Record<string, unknown>;
  };
  const named = [...workflow.matchAll(/'"([a-z0-9-]+)"'/g)].map((m) => m[1]);
  expect(named.length).toBeGreaterThan(0);
  for (const name of named) expect(Object.keys(areas)).toContain(name ?? "");
  const jobs = (
    load(workflow) as {
      jobs: Record<string, { if?: string; needs?: string | string[] }>;
    }
  ).jobs;
  expect(jobs["drive-pr-suite"]?.if).toContain('"drive-pr"');
  expect(jobs["gate-set"]?.needs).toBe("areas");
});
