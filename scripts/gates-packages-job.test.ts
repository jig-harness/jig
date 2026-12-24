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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { repoFiles } from "../lib/files.ts";
import { isRecord } from "../lib/record.ts";
import { load } from "../lib/vendor/js-yaml.mjs";
import {
  PACKAGE_SHARDS,
  validateWorkflowShards,
} from "../tools/packages/ci-shards.ts";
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

// The PostgreSQL shards each start a disposable primary with a synchronous
// standby and refuse to run without its URL; the boundary shard skips
// PostgreSQL and runs only package boundary checks.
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
  const shardRun = steps.findIndex((step) =>
    String(step.run ?? "").includes("tools/packages/ci-shards.ts --run"),
  );
  expect(setup).toBeGreaterThan(-1);
  expect(shardRun).toBeGreaterThan(setup);
  // A failing setup or shard run must fail the job.
  for (const index of [setup, shardRun])
    expect(steps[index]?.["continue-on-error"]).toBeUndefined();
  expect(steps.some((step) => step.id === "install")).toBe(true);
  expect(steps[setup]?.if).toBe(
    "$" +
      "{{ !cancelled() && matrix.shard != 'boundary' && steps.install.outcome == 'success' }}",
  );
  expect(steps[shardRun]?.if).toBe(
    "$" + "{{ !cancelled() && steps.hub-postgres.outcome == 'success' }}",
  );
  const env = steps[shardRun]?.env as Record<string, string>;
  expect(env.JIG_HUB_POSTGRES_TEST_URL).toBe(
    "$" + "{{ steps.hub-postgres.outputs.url }}",
  );
  expect(env.PACKAGE_SHARD).toBe("$" + "{{ matrix.shard }}");
  expect(String(steps[shardRun]?.run)).toContain(
    '"${JIG_HUB_POSTGRES_TEST_URL:?',
  );
  expect(validateWorkflowShards(ROOT)).toEqual([]);
  // The image is pinned by digest, as the actions are by commit.
  const image = (steps[setup]?.env as Record<string, string> | undefined)
    ?.HUB_POSTGRES_VERSION;
  expect(image).toMatch(/^[0-9][0-9.]*-alpine@sha256:[0-9a-f]{64}$/);
});

test("the retry PostgreSQL gate rejects a missing, skipped or failed case", () => {
  const retryPhases = PACKAGE_SHARDS.flatMap((s) => s.phases).filter(
    (p) => p.kind === "retry",
  );
  expect(retryPhases.map((p) => p.files)).toEqual([
    ["tools/packages/hub-retry.test.ts"],
  ]);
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
      const result = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, "tools/packages/hub-retry-cases.ts"),
          report,
        ],
        { cwd: ROOT },
      );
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

function runPostgresScript(replication: string, hostPort?: string) {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-postgres-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // Docker publishes the primary on loopback and reports its binding.
    // Container and network IDs must never reach the script's stdout.
    writeFileSync(
      join(bin, "docker"),
      `#!/usr/bin/env bash
case "$1" in
  inspect) exit 1 ;;
  run)
    if [ "$3" = --name ] && [ "$4" = jig-hub-postgres-primary ]; then
      [ "$7" = -p ] && [ "$8" = '127.0.0.1:${hostPort ?? ""}:5432' ] || exit 1
    fi
    echo stub-id ;;
  port)
    [ "$2" = jig-hub-postgres-primary ] && [ "$3" = 5432/tcp ] || exit 1
    echo '127.0.0.1:${hostPort ?? "46127"}' ;;
  *)
    case "$*" in *pg_stat_replication*) echo '${replication}';; *) echo stub-id;; esac ;;
esac
`,
      { mode: 0o755 },
    );
    const result = Bun.spawnSync(
      ["bash", join(ROOT, "tools/packages/start-hub-postgres.sh")],
      {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HUB_POSTGRES_DEADLINE_SECONDS: "1",
          ...(hostPort === undefined ? {} : { HUB_POSTGRES_PORT: hostPort }),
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
  "the PostgreSQL setup prints Docker's published port in the owner URL",
  () => {
    const result = runPostgresScript("sb|sync");
    expectSpawnExit(result, 0, "start-hub-postgres.sh");
    expect(result.stdout).toBe(
      "postgres://hub_owner@127.0.0.1:46127/jig_hub_test\n",
    );
  },
);

posixOnly("the PostgreSQL setup accepts an explicit host port", () => {
  const result = runPostgresScript("sb|sync", "15432");
  expectSpawnExit(result, 0, "start-hub-postgres.sh");
  expect(result.stdout).toBe(
    "postgres://hub_owner@127.0.0.1:15432/jig_hub_test\n",
  );
});

// Docker Hub refuses a pull now and then (403 on its token endpoint).
// The image is absent here unless STUB_CACHED is set, so the script pulls it
// itself: at most three tries with a growing pause, each try bounded, and
// nothing started unless one succeeds. A stubbed `sleep` records the pauses
// instead of waiting them; the bound itself runs on the real clock.
const PINNED = `18-alpine@sha256:${"a".repeat(64)}`;

function runPullScript(
  refusals: number,
  extraEnv: Record<string, string> = {},
  withoutTimeout = false,
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-postgres-pull-"));
  try {
    const bin = join(dir, "bin");
    const calls = join(dir, "calls");
    mkdirSync(bin);
    writeFileSync(calls, "");
    // A PATH with only the tools the script and its stubs need, and no
    // timeout(1), as on a host without GNU coreutils.
    const tools = join(dir, "tools");
    mkdirSync(tools);
    for (const tool of ["bash", "grep", "perl"]) {
      const found = Bun.which(tool);
      if (found) symlinkSync(found, join(tools, tool));
    }
    writeFileSync(
      join(bin, "sleep"),
      `#!/usr/bin/env bash\necho "sleep $*" >> "$STUB_CALLS"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "docker"),
      `#!/usr/bin/env bash
echo "docker $*" >> "$STUB_CALLS"
case "$1" in
  inspect) exit 1 ;;
  image)
    [ "$2" = inspect ] && [ "$3" = 'postgres:${PINNED}' ] && [ -n "\${STUB_CACHED:-}" ] ;;
  pull)
    [ "$2" = 'postgres:${PINNED}' ] || exit 2
    n=$(grep -c '^docker pull' "$STUB_CALLS")
    if [ "$n" -le "$STUB_REFUSALS" ]; then
      if [ "\${STUB_PULL_HANG:-}" = ignore-alarm ]; then trap '' ALRM; fi
      if [ -n "\${STUB_PULL_HANG:-}" ]; then exec /bin/sleep 30; fi
      echo 'Error response from daemon: Head: failed to fetch oauth token: 403 Forbidden' >&2
      exit 1
    fi
    echo pulled ;;
  run)
    case "$*" in *' --pull=never postgres:${PINNED} '*) echo stub-id ;; *) exit 3 ;; esac ;;
  port) echo '127.0.0.1:46127' ;;
  *)
    case "$*" in *pg_stat_replication*) echo 'sb|sync';; *) echo stub-id;; esac ;;
esac
`,
      { mode: 0o755 },
    );
    const result = Bun.spawnSync(
      ["bash", join(ROOT, "tools/packages/start-hub-postgres.sh")],
      {
        env: {
          PATH: `${bin}:${withoutTimeout ? tools : process.env.PATH}`,
          STUB_CALLS: calls,
          STUB_REFUSALS: String(refusals),
          HUB_POSTGRES_DEADLINE_SECONDS: "1",
          HUB_POSTGRES_VERSION: PINNED,
          ...extraEnv,
        },
        timeout: 60_000,
      },
    );
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const verbs = (calls: string[]) =>
  calls
    .filter((c) => !c.startsWith("docker image inspect"))
    .map((c) => /^(docker \w+|sleep \S+)/.exec(c)?.[1] ?? c)
    .filter((c) => /^(docker (pull|network|run)|sleep)/.test(c));

posixOnly(
  "the PostgreSQL setup pulls the pinned image again after a refused pull",
  () => {
    const result = runPullScript(2);
    expectSpawnExit(result, 0, "start-hub-postgres.sh");
    expect(result.stdout).toBe(
      "postgres://hub_owner@127.0.0.1:46127/jig_hub_test\n",
    );
    // Growing pauses between the tries, all before anything starts, and the
    // containers start with the pulled image and no pull of their own.
    expect(verbs(result.calls)).toEqual([
      "docker pull",
      "sleep 10",
      "docker pull",
      "sleep 20",
      "docker pull",
      "docker network",
      "docker run",
      "docker run",
    ]);
    expect(result.stderr).toContain(`pull 1 of 3 of postgres:${PINNED}`);
    expect(result.stderr).toContain("pull 1 of 3 exited 1");
    expect(result.stderr).toContain("pull 2 of 3 exited 1");
    expect(result.stderr).toContain("trying again in 10s");
    expect(result.stderr).toContain("trying again in 20s");
  },
);

posixOnly(
  "the PostgreSQL setup fails closed after three refused pulls and starts nothing",
  () => {
    const result = runPullScript(3, { GITHUB_ACTIONS: "true" });
    expectSpawnExit(result, 1, "start-hub-postgres.sh");
    expect(result.stdout).toBe("");
    expect(verbs(result.calls)).toEqual([
      "docker pull",
      "sleep 10",
      "docker pull",
      "sleep 20",
      "docker pull",
    ]);
    expect(result.stderr).toContain(
      `::error::could not pull postgres:${PINNED} after 3 tries`,
    );
    expect(result.stderr).toContain("403 Forbidden");
  },
);

posixOnly(
  "the PostgreSQL setup bounds each pull try",
  () => {
    const started = performance.now();
    const result = runPullScript(3, {
      STUB_PULL_HANG: "1",
      HUB_POSTGRES_PULL_SECONDS: "1",
    });
    expectSpawnExit(result, 1, "start-hub-postgres.sh");
    for (const n of [1, 2, 3])
      expect(result.stderr).toMatch(
        new RegExp(`pull ${n} of 3 exited (124|137) \\(timed out after 1s\\)`),
      );
    expect(verbs(result.calls).filter((c) => c === "docker pull")).toHaveLength(
      3,
    );
    // Three bounded tries, not three 30-second hangs.
    expect(performance.now() - started).toBeLessThan(20_000);
  },
  30_000,
);

// The Docker CLI ignores SIGALRM, so the fallback must stop the command with
// the signals timeout(1) sends, not an alarm of the command's own.
posixOnly(
  "the PostgreSQL setup bounds each pull try without timeout(1)",
  () => {
    const started = performance.now();
    const result = runPullScript(
      3,
      { STUB_PULL_HANG: "ignore-alarm", HUB_POSTGRES_PULL_SECONDS: "1" },
      true,
    );
    expectSpawnExit(result, 1, "start-hub-postgres.sh");
    for (const n of [1, 2, 3])
      expect(result.stderr).toContain(
        `pull ${n} of 3 exited 124 (timed out after 1s)`,
      );
    expect(performance.now() - started).toBeLessThan(20_000);
  },
  30_000,
);

posixOnly("the PostgreSQL setup does not pull an image it already has", () => {
  const result = runPullScript(3, { STUB_CACHED: "1" });
  expectSpawnExit(result, 0, "start-hub-postgres.sh");
  expect(verbs(result.calls)).toEqual([
    "docker network",
    "docker run",
    "docker run",
  ]);
});

// A standby that lost its connection asks for WAL from where it stopped; a
// checkpoint must not remove that WAL first (#5112), and what a slot keeps
// must stay bounded inside the primary's tmpfs.
posixOnly(
  "the PostgreSQL setup keeps the standby's WAL in a bounded replication slot",
  () => {
    const result = runPullScript(0, { STUB_CACHED: "1" });
    expectSpawnExit(result, 0, "start-hub-postgres.sh");
    const run = (container: string) =>
      result.calls.find(
        (c) => c.startsWith("docker run") && c.includes(`--name ${container} `),
      ) ?? "";
    // The bound is the reviewed one: 0 would keep nothing, more would not fit.
    expect(run("jig-hub-postgres-primary")).toMatch(
      / -c max_slot_wal_keep_size=1GB( |$)/,
    );
    // -R names the slot in the standby's own settings.
    expect(run("jig-hub-postgres-standby")).toMatch(
      /pg_basebackup --create-slot --slot=sb [^&]* -R /,
    );
  },
);

posixOnly(
  "the PostgreSQL setup refuses another registry or an unbounded pull before calling Docker",
  () => {
    for (const env of [
      { HUB_POSTGRES_VERSION: "evil.example:5000/postgres" },
      { HUB_POSTGRES_VERSION: "18@sha256:short" },
      { HUB_POSTGRES_PULL_SECONDS: "0" },
      { HUB_POSTGRES_PULL_SECONDS: "1m" },
      { HUB_POSTGRES_PULL_SECONDS: "301" },
    ]) {
      const result = runPullScript(0, env);
      expectSpawnExit(
        result,
        1,
        `start-hub-postgres.sh ${JSON.stringify(env)}`,
      );
      expect(result.calls).toEqual([]);
    }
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
});
