// Contracts for the dedicated workspace packages CI job and single-run replay tests:
// - root test discovery skips packages/*/replay/** so CI executes each replay test once;
// - change-area planning selects `packages` for package and package-toolchain edits,
//   not for docs-only or unrelated skill edits;
// - gates.yml runs `packages` in its own job with a Turborepo cache and skips
//   `bun run packages` inside `gate-set`, while `gates` requires `packages`;
// - local `bun run gates` and nightly runs still run `bun run packages` when
//   JIG_GATES_SKIP_PACKAGES is unset.
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { repoFiles } from "../lib/files.ts";
import { isRecord } from "../lib/record.ts";
import { load } from "../lib/vendor/js-yaml.mjs";
import { requiredRetryCases } from "../tools/packages/hub-retry-cases.ts";
import { planChange, validDocument } from "./change-areas.ts";
import { gateRun, SKIP_PACKAGES_ENV } from "./gates.ts";
import { fileReader, runnableTests } from "./test-reach.ts";

const ROOT = join(import.meta.dir, "..");

type Step = Record<string, unknown>;
type Job = {
  if?: string;
  needs?: string | string[];
  "timeout-minutes"?: number;
  steps?: unknown[];
};

const stepsOf = (job: Job | undefined): Step[] =>
  (job?.steps ?? []).filter(isRecord);

test("root test discovery leaves package replay tests to the package gate", () => {
  const tests = runnableTests(repoFiles(ROOT), fileReader(ROOT));
  expect(
    tests.filter((path) => /^packages\/[^/]+\/replay\//.test(path)),
  ).toEqual([]);
});

test("change-area planning selects packages for package and toolchain edits, not docs", () => {
  const doc = validDocument(ROOT);
  const packageChanges = [
    "packages/app/src/display.ts",
    "packages/protocol/src/index.ts",
    "packages/boundaries.json",
    "tools/packages/check.ts",
    "package.json",
    "bun.lock",
    "lib/cli.ts",
  ];
  const otherChanges = [
    "design/plan.md",
    "README.md",
    "plugin/skills/audit/SKILL.md",
  ];
  // Use the live catalog with a representative inventory. Each plan walks
  // its inventory, and each path here needs an independent selection.
  const tracked = [
    ...packageChanges,
    ...otherChanges,
    "bunfig.toml",
    "scripts/test.ts",
    "tools/packages/hub-viewer-cli.test.ts",
  ];
  const read = fileReader(ROOT);
  for (const file of packageChanges) {
    const planned = planChange([file], doc, tracked, read);
    expect(planned.areas).toContain("packages");
  }
  for (const file of otherChanges) {
    const planned = planChange([file], doc, tracked, read);
    expect(planned.areas).not.toContain("packages");
  }
  expect(Object.keys(doc.areas)).toContain("packages");
});

test("change-areas --all selects every area, the workspace packages included", () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => value !== undefined && key !== "GITHUB_OUTPUT",
    ),
  ) as Record<string, string>;
  const run = Bun.spawnSync(
    [process.execPath, join(ROOT, "scripts", "change-areas.ts"), "--all"],
    { cwd: ROOT, env, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
  );
  expectSpawnExit(run, 0, "change-areas --all");
  const resolved = JSON.parse(run.stdout.toString()) as { areas: string[] };
  expect(resolved.areas).toContain("packages");
});

test("gates.yml runs the workspace packages in their own cached job and skips them in gate-set", () => {
  const wf = load(
    readFileSync(join(ROOT, ".github/workflows/gates.yml"), "utf8"),
  ) as { jobs: Record<string, Job> };
  const gateSetRun = stepsOf(wf.jobs["gate-set"]).find(
    (step) => step.run === "bun run gates",
  );
  const gateSetEnv = isRecord(gateSetRun?.env) ? gateSetRun.env : {};
  expect(gateSetEnv[SKIP_PACKAGES_ENV]).toBe("1");

  const pkgJob = wf.jobs.packages;
  expect(pkgJob).toBeDefined();
  expect(pkgJob?.needs).toBe("areas");
  expect(pkgJob?.if).toContain('"packages"');
  expect(pkgJob?.if).toContain("ci:hold");
  expect(pkgJob?.if).toContain("github.event.label.name != 'ci:hold'");
  expect(pkgJob?.["timeout-minutes"]).toBeGreaterThan(0);

  const steps = stepsOf(pkgJob);
  const bunCacheIndex = steps.findIndex(
    (step) =>
      /^actions\/cache@[0-9a-f]{40}$/.test(String(step.uses ?? "")) &&
      isRecord(step.with) &&
      String(step.with.path ?? "").includes(".bun/install/cache"),
  );
  const installIndex = steps.findIndex(
    (step) => typeof step.run === "string" && step.run.includes("bun install"),
  );
  expect(bunCacheIndex).toBeGreaterThanOrEqual(0);
  expect(installIndex).toBeGreaterThan(bunCacheIndex);

  const turboCache = steps.find(
    (step) =>
      /^actions\/cache@[0-9a-f]{40}$/.test(String(step.uses ?? "")) &&
      isRecord(step.with) &&
      step.with.path === "node_modules/.cache/turbo",
  );
  expect(turboCache).toBeDefined();
  const key = String((turboCache?.with as Record<string, unknown>)?.key ?? "");
  for (const part of [
    "runner.os",
    "runner.arch",
    "packages/turbo.json",
    "bun.lock",
    "mise.toml",
  ])
    expect(key).toContain(part);

  const packagesStep = steps.find((step) =>
    String(step.run ?? "").includes("bun run packages"),
  );
  expect(packagesStep).toBeDefined();
  const stepEnv = isRecord(packagesStep?.env) ? packagesStep.env : {};
  expect(stepEnv.EVENT_NAME).toBe("$" + "{{ github.event_name }}");
  expect(stepEnv.BEFORE_SHA).toBe("$" + "{{ github.event.before }}");
  // A pull request compares with the first parent of the merge it checks out,
  // as the area resolver does, not with a branch name that can move.
  expect(String(packagesStep?.run)).toContain(
    'if [ "$EVENT_NAME" = pull_request ]; then\n  bun run packages --base HEAD^1\nelif',
  );

  const gatesJob = wf.jobs.gates;
  expect(gatesJob?.needs).toContain("packages");
  const requireStep = stepsOf(gatesJob).find(
    (step) => step.name === "Require every selected job",
  );
  const requireEnv = isRecord(requireStep?.env) ? requireStep.env : {};
  expect(requireEnv.PACKAGES).toBe("$" + "{{ needs.packages.result }}");
  expect(requireEnv.PACKAGES_SELECTED).toBe(
    "$" + "{{ contains(needs.areas.outputs.areas, '\"packages\"') }}",
  );
});

// The step's script runs for real against a scratch repository, with `bun`
// replaced by a recorder, so each arm is checked by what it does: the
// arguments `bun run packages` receives, and whether a previous tip that cannot
// be compared with fails the step before anything runs. The script is bash and
// the recorder a bash file, so these tests run where bash is the shell, not on
// the Windows nightly.
const posixOnly = test.skipIf(process.platform === "win32");
function packagesStepRun(): string {
  const wf = load(
    readFileSync(join(ROOT, ".github/workflows/gates.yml"), "utf8"),
  ) as { jobs: Record<string, Job> };
  const step = stepsOf(wf.jobs.packages).find(
    (candidate) => candidate.name === "Run package boundary checks",
  );
  expect(typeof step?.run).toBe("string");
  return String(step?.run);
}

type Tips = { first: string; head: string; rewritten: string };

function runPackagesStep(
  env: Record<string, string>,
  beforeSha?: (tips: Tips) => string,
): {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  bunCalls: string[];
  tips: Tips;
} {
  const dir = mkdtempSync(join(tmpdir(), "jig-packages-step-"));
  try {
    const repo = join(dir, "repo");
    const bin = join(dir, "bin");
    const log = join(dir, "bun.log");
    mkdirSync(repo);
    mkdirSync(bin);
    writeFileSync(
      join(bin, "bun"),
      '#!/usr/bin/env bash\necho "$*" >> "$BUN_LOG"\n',
      { mode: 0o755 },
    );
    // Global and system configuration (signing, hooks) must not reach the
    // scratch repository's commits.
    const scratch = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    const gitIn = (cwd: string, ...args: string[]): string => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd,
        env: scratch,
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(result, 0, `git ${args.join(" ")}`);
      return result.stdout.toString().trim();
    };
    const git = (...args: string[]): string => gitIn(repo, ...args);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const first = git("rev-parse", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "second");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "rewritten", first);
    git("commit", "-q", "--allow-empty", "-m", "rewritten");
    const rewritten = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    const result = Bun.spawnSync(["bash", "-c", packagesStepRun()], {
      cwd: repo,
      env: {
        ...scratch,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        BUN_LOG: log,
        ...env,
        ...(beforeSha
          ? { BEFORE_SHA: beforeSha({ first, head, rewritten }) }
          : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const calls = existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n")
      : [];
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      bunCalls: calls,
      tips: { first, head, rewritten },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NO_TIP = "0000000000000000000000000000000000000000";

posixOnly(
  "the packages step compares a pull request with the first parent of its merge",
  () => {
    const run = runPackagesStep({
      EVENT_NAME: "pull_request",
      BEFORE_SHA: "",
    });
    expectSpawnExit(run, 0);
    expect(run.bunCalls).toEqual(["run packages --base HEAD^1"]);
  },
);

posixOnly("the packages step takes main's base only for a new branch", () => {
  for (const before of ["", NO_TIP]) {
    const run = runPackagesStep({
      EVENT_NAME: "push",
      BEFORE_SHA: before,
    });
    expectSpawnExit(run, 0);
    expect(run.bunCalls).toEqual(["run packages --all"]);
  }
});

posixOnly(
  "the packages step compares a push with the tip the branch had before it",
  () => {
    const run = runPackagesStep({ EVENT_NAME: "push" }, (tips) => tips.first);
    expectSpawnExit(run, 0);
    expect(run.bunCalls).toEqual([
      `run packages --all --base ${run.tips.first}`,
    ]);
  },
);

posixOnly(
  "the packages step fails when the previous tip cannot be compared with",
  () => {
    const unloadable = runPackagesStep({
      EVENT_NAME: "push",
      BEFORE_SHA: "1234567890abcdef1234567890abcdef12345678",
    });
    expectSpawnExit(unloadable, 1);
    expect(unloadable.stdout).toContain("cannot be loaded");
    expect(unloadable.bunCalls).toEqual([]);

    const rewritten = runPackagesStep(
      { EVENT_NAME: "push" },
      (tips) => tips.rewritten,
    );
    expectSpawnExit(rewritten, 1);
    expect(rewritten.stdout).toContain("not an ancestor");
    expect(rewritten.bunCalls).toEqual([]);
  },
);

test("JIG_GATES_SKIP_PACKAGES omits only the packages stage when set to 1", () => {
  const skipped = gateRun(false, "checks", ROOT, {
    CI: "true",
    [SKIP_PACKAGES_ENV]: "1",
  });
  expect(skipped.stages.map((s) => s.name)).not.toContain("bun run packages");
  expect(skipped.notes.some((n) => n.includes(SKIP_PACKAGES_ENV))).toBe(true);

  const kept = gateRun(false, "checks", ROOT, { CI: "true" });
  expect(kept.stages.map((s) => s.name)).toContain("bun run packages");
});

// The installed Hub walkthrough needs a PostgreSQL primary with a synchronous
// standby; the packages job starts the pair and refuses to run the test
// without its URL.
test("the packages job starts the PostgreSQL pair before the walkthrough and refuses an empty URL", () => {
  const wf = load(
    readFileSync(join(ROOT, ".github/workflows/gates.yml"), "utf8"),
  ) as { jobs: Record<string, Job> };
  const steps = stepsOf(wf.jobs.packages);
  const setup = steps.findIndex(
    (step) =>
      step.id === "hub-postgres" &&
      String(step.run).includes("tools/packages/start-hub-postgres.sh"),
  );
  const walkthrough = steps.findIndex((step) =>
    String(step.run ?? "").includes("./tools/packages/hub-program.test.ts"),
  );
  expect(setup).toBeGreaterThan(-1);
  expect(walkthrough).toBeGreaterThan(setup);
  // A failing setup or walkthrough must fail the job.
  for (const index of [setup, walkthrough])
    expect(steps[index]?.["continue-on-error"]).toBeUndefined();
  expect(steps.some((step) => step.id === "install")).toBe(true);
  expect(steps[setup]?.if).toBe(
    "$" + "{{ !cancelled() && steps.install.outcome == 'success' }}",
  );
  expect(steps[walkthrough]?.if).toBe(
    "$" + "{{ !cancelled() && steps.hub-postgres.outcome == 'success' }}",
  );
  const env = steps[walkthrough]?.env as Record<string, string>;
  expect(env.JIG_HUB_POSTGRES_TEST_URL).toBe(
    "$" + "{{ steps.hub-postgres.outputs.url }}",
  );
  expect(String(steps[walkthrough]?.run)).toContain(
    '"${JIG_HUB_POSTGRES_TEST_URL:?',
  );
  // The other cases need no database, so the step also proves that each
  // PostgreSQL case ran and passed rather than being skipped.
  const script = String(steps[walkthrough]?.run);
  expect(script).toContain("pipefail");
  // The files share one database.
  expect(script).toContain("bun run test --parallel=1 ");
  // The whole line, so a longer name does not stand in for one that is gone.
  expect(script).toContain('grep -qE "^\\(pass\\) $walk \\[[0-9.]+ms\\]$"');
  for (const [file, name] of [
    [
      "hub-program.test.ts",
      "open Relay, try login and work, stop during a held request and restart",
    ],
    [
      "hub-sources-program.test.ts",
      "take signed deliveries on the installed Hub, read their items and hold what it cannot read",
    ],
    [
      "hub-connector-program.test.ts",
      "take an enrolled connector's reports on the installed Hub, and nothing its grant does not cover",
    ],
    [
      "hub-dispatch-program.test.ts",
      "offer one issue to the enrolled host on the installed Hub, also after a restart",
    ],
    [
      "hub-sources-program.test.ts",
      "read the bound repository's work with the installed client and no host",
    ],
    [
      "first-run.test.ts",
      "take an issue from dispatch to one draft pull request, and then the next issue",
    ],
    [
      "first-run.test.ts",
      "do nothing twice when the Hub, the dispatcher or the harness is killed",
    ],
    [
      "after-merge.test.ts",
      "settle a merge once and follow it up, also when nobody told the Hub",
    ],
    [
      "after-merge.test.ts",
      "write nothing twice when the host dies, and nothing after a stop or a revert",
    ],
    [
      "after-merge.test.ts",
      "leave the issue of a pull request closed without a merge to a person",
    ],
    [
      "repair-rounds.test.ts",
      "answer a review and repair the checks, one bounded round after the other",
    ],
    [
      "repair-rounds.test.ts",
      "repair a pull request once when the Hub or the dispatcher is killed",
    ],
    [
      "repair-rounds.test.ts",
      "resolve a conflict with the base in one merge commit, and never an outdated one",
    ],
    [
      "repair-rounds.test.ts",
      "resolve a conflict once when the Hub or the dispatcher is killed",
    ],
    [
      "repair-rounds.test.ts",
      "end a round when its pull request is merged, and follow the merge up",
    ],
    [
      "hub-merge-readiness.test.ts",
      "a Hub restart keeps the comparison and original readiness expiry",
    ],
  ] as const) {
    expect(script).toContain(`./tools/packages/${file}`);
    expect(script).toContain(`"${name}"`);
    expect(readFileSync(join(ROOT, "tools/packages", file), "utf8")).toContain(
      `"${name}"`,
    );
  }
  const checkpoint = steps.findIndex((step) =>
    String(step.run ?? "").includes(
      "./tools/packages/recovery-log/postgres-checkpoint.test.ts",
    ),
  );
  expect(checkpoint).toBeGreaterThan(walkthrough);
  // A failed walkthrough must not skip the start from a checkpoint.
  expect(steps[checkpoint]?.["continue-on-error"]).toBeUndefined();
  expect(steps[checkpoint]?.if).toBe(steps[walkthrough]?.if);
  const checkpointEnv = steps[checkpoint]?.env as Record<string, string>;
  expect(checkpointEnv.JIG_HUB_POSTGRES_TEST_URL).toBe(
    "$" + "{{ steps.hub-postgres.outputs.url }}",
  );
  expect(String(steps[checkpoint]?.run)).toContain(
    '"${JIG_HUB_POSTGRES_TEST_URL:?',
  );
  expect(String(steps[checkpoint]?.run)).toContain("pipefail");
  expect(String(steps[checkpoint]?.run)).toContain(
    "./tools/packages/recovery-log/hub-start.test.ts",
  );
  const run = String(steps[checkpoint]?.run);
  // Every case of both files is named, so none can be skipped unnoticed.
  const cases = ["postgres-checkpoint", "hub-start"].flatMap((name) =>
    [
      ...readFileSync(
        join(ROOT, `tools/packages/recovery-log/${name}.test.ts`),
        "utf8",
      ).matchAll(/^test[^"]*"([^"]+)"/gm),
    ].map((match) => String(match[1])),
  );
  expect(cases.length).toBeGreaterThan(0);
  expect(run.split("<<'CASES'\n")[1]?.split("\nCASES")[0]?.split("\n")).toEqual(
    cases,
  );
  const passed = cases.map((name) => `(pass) ${name} [12.34ms]`);
  expect(checkpointCases(run, passed)).toBe(0);
  for (const index of cases.keys()) {
    expect(checkpointCases(run, passed.toSpliced(index, 1))).toBe(1);
    expect(
      checkpointCases(run, passed.with(index, `(skip) ${cases[index]}`)),
    ).toBe(1);
    expect(
      checkpointCases(
        run,
        passed.with(index, `(pass) ${cases[index]} again [1.00ms]`),
      ),
    ).toBe(1);
  }
  expect(String(steps[walkthrough]?.run)).not.toContain(
    "postgres-checkpoint.test.ts",
  );
  // The image is pinned by digest, as the actions are by commit.
  const image = (steps[setup]?.env as Record<string, string> | undefined)
    ?.HUB_POSTGRES_VERSION;
  expect(image).toMatch(/^[0-9][0-9.]*-alpine@sha256:[0-9a-f]{64}$/);
});

test("the retry PostgreSQL gate rejects a missing, skipped or failed case", () => {
  const workflow = load(
    readFileSync(join(ROOT, ".github/workflows/gates.yml"), "utf8"),
  ) as {
    jobs: {
      packages: { steps: { run?: string; "continue-on-error"?: boolean }[] };
    };
  };
  const retry = workflow.jobs.packages.steps.find(({ run }) =>
    run?.includes("hub-retry.out"),
  );
  expect(retry).toBeDefined();
  expect(retry?.["continue-on-error"]).toBeUndefined();
  const run = retry?.run ?? "";
  expect(run).toContain('"${JIG_HUB_POSTGRES_TEST_URL:?');
  expect(run).toContain("bun run test ./tools/packages/hub-retry.test.ts");
  expect(run).toContain("pipefail");
  const command = 'bun tools/packages/hub-retry-cases.ts "$report"';
  expect(run.split("\n")).toContain(command);
  const check = run.slice(run.indexOf(command));
  const passed = requiredRetryCases.map((name) => `(pass) ${name} [1.25ms]`);
  for (const [cases, status] of [
    [passed, 0],
    [passed.slice(1), 1],
    [[...passed.slice(1), "(pass) extra case [1.25ms]"], 1],
    [[...passed, "(skip) extra case"], 1],
    [[...passed, "(fail) extra case [1.25ms]"], 1],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-retry-"));
    try {
      const report = join(dir, "hub-retry.out");
      writeFileSync(report, `${cases.join("\n")}\n`);
      const result = Bun.spawnSync(["bash", "-e", "-c", check], {
        cwd: ROOT,
        env: { ...process.env, report },
      });
      expectSpawnExit(
        {
          exitCode: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        },
        status,
        "PostgreSQL retry report check",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Runs the step's check of its own output, without the tests themselves. */
function checkpointCases(run: string, output: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-checkpoint-"));
  try {
    writeFileSync(join(dir, "hub-checkpoint.out"), `${output.join("\n")}\n`);
    return Bun.spawnSync(
      ["bash", "-e", "-c", run.slice(run.indexOf("while IFS="))],
      { env: { ...process.env, RUNNER_TEMP: dir } },
    ).exitCode;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runPostgresScript(replication: string) {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-postgres-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // A docker that fails `inspect` (no old containers), prints the given
    // replication state for the pg_stat_replication query and answers the rest
    // with an id, as the real one does, which must never reach stdout.
    writeFileSync(
      join(bin, "docker"),
      `#!/usr/bin/env bash
[ "$1" = inspect ] && exit 1
case "$*" in *pg_stat_replication*) echo '${replication}';; *) echo stub-id;; esac
exit 0
`,
      { mode: 0o755 },
    );
    const result = Bun.spawnSync(
      ["bash", join(ROOT, "tools/packages/start-hub-postgres.sh")],
      {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HUB_POSTGRES_DEADLINE_SECONDS: "1",
        },
      },
    );
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

posixOnly(
  "the PostgreSQL setup fails without a URL unless the standby is synchronous",
  () => {
    const result = runPostgresScript("sb|async");
    expectSpawnExit(result, 1, "start-hub-postgres.sh");
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "waiting for the standby to be synchronous",
    );
  },
);

posixOnly(
  "the PostgreSQL setup prints the owner URL once the standby is synchronous",
  () => {
    const result = runPostgresScript("sb|sync");
    expectSpawnExit(result, 0, "start-hub-postgres.sh");
    expect(result.stdout).toBe(
      "postgres://hub_owner@127.0.0.1:57432/jig_hub_test\n",
    );
  },
);

test("the recovery gate runs after a merge, with a server, time for its verdict and no way to pass unseen", () => {
  const { jobs } = load(
    readFileSync(join(ROOT, ".github/workflows/gates.yml"), "utf8"),
  ) as { jobs: Record<string, Job> };
  const job = jobs["recovery-gate"];
  expect(job?.if).toBe("$" + "{{ github.event_name == 'push' }}");
  expect(job).not.toHaveProperty("continue-on-error");
  const steps = stepsOf(job);
  const at = (command: string) =>
    steps.findIndex((step) => String(step.run ?? "").includes(command));
  const gate = at("bun tools/packages/hub-recovery-gate.ts");
  expect(at("tools/packages/start-hub-postgres.sh")).toBeGreaterThan(
    at("bun install --frozen-lockfile"),
  );
  expect(gate).toBeGreaterThan(at("tools/packages/start-hub-postgres.sh"));
  const { run, env, "timeout-minutes": minutes } = steps[gate] ?? {};
  expect(steps[gate]).not.toHaveProperty("continue-on-error");
  expect(steps[gate]).not.toHaveProperty("if");
  expect(env).toMatchObject({
    JIG_HUB_POSTGRES_TEST_URL: "$" + "{{ steps.hub-postgres.outputs.url }}",
  });
  expect(run).toContain('"${JIG_HUB_POSTGRES_TEST_URL:?');
  // The command ends before the runner stops the step, or a hung suite would
  // leave neither its evidence nor a verdict.
  const within = /--within (\d+)/.exec(String(run))?.[1];
  expect(Number(within)).toBeLessThan(Number(minutes) * 60);
  // A push's `gates` waits for it and passes only when it passed.
  const gates = jobs.gates;
  expect(gates?.needs).toContain("recovery-gate");
  const required = stepsOf(gates).find(
    ({ name }) => name === "Require every selected job",
  );
  expect(required?.env).toMatchObject({
    RECOVERY_GATE: "$" + "{{ needs.recovery-gate.result }}",
    RECOVERY_GATE_SELECTED: "$" + "{{ github.event_name == 'push' }}",
  });
  expect(String(required?.run)).toContain(
    '[ "$RECOVERY_GATE" = success ] || failed=',
  );
});
