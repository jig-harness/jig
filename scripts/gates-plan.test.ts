import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { isoFromMs } from "../plugin/shared/time.ts";

test("the gate set prepares the protocol before the cheap stages", async () => {
  const { plan, CHECKS, heavyStages, testStage } = await import("./gates.ts");
  const test = testStage(["suite/**"], () => []);
  const full = plan(false, test).map((stage) => stage.name);
  const fast = plan(true, test).map((stage) => stage.name);
  // Type checking the storage adapter's tests reads the generated validators.
  expect(fast).toEqual([
    "bun run --cwd packages/protocol generate",
    "bun scripts/check-context-budget.ts",
    "bun run format:check",
    "bun scripts/gates-lint.ts --changed",
    "bun run typecheck",
    "bun run pins",
    ...CHECKS.map((stage) => stage.name),
  ]);
  // The full set prepares the protocol before the quick stages so no batch
  // waits on a mid-run barrier, followed by the heavy stages.
  const heavy = heavyStages(test).map((stage) => stage.name);
  expect(heavy).toEqual([
    "bun run deadcode",
    "bun run audit",
    "bun run quality",
    "bun run test '--path-ignore-patterns=suite/**'",
    "bun run build",
    "bun run packages",
  ]);
  expect(full).toEqual([
    ...fast.map((name) =>
      name.replace("gates-lint.ts --changed", "gates-lint.ts"),
    ),
    ...heavy,
  ]);
  // The repository checks, stated here rather than read back from CHECKS:
  // the lockstep gate first, judging install scripts before anything else.
  expect(CHECKS.map((stage) => stage.name)).toEqual([
    "bun scripts/check-supply-chain-lockstep.ts",
    "bun scripts/check-md-links.ts",
    "bun scripts/check-website-sync-record.ts",
    "bun scripts/check-instruction-paths.ts",
    "bun scripts/check-skill-fallbacks.ts",
    "bun scripts/check-md-tables.ts",
    "bun scripts/check-glossary-coverage.ts",
    "bun scripts/check-no-tracker-refs.ts",
    "bun scripts/check-tracker-boundary.ts",
    "bun scripts/check-controller-isolation.ts",
    "bun scripts/check-hub-protocol-compat.ts",
    "bun scripts/check-skill-groups.ts",
    "bun scripts/check-records-registry.ts",
    "bun scripts/check-throws.ts",
    "bun scripts/check-portability.ts",
    "bun scripts/check-licences.ts",
    "bun scripts/check-workflow-safety.ts",
    "bun scripts/check-workflow-conventions.ts",
    "bun scripts/check-release-signing.ts",
    "bun scripts/check-package-shards.ts",
    "bun scripts/check-schedules-declared.ts",
    "bun scripts/check-nightly-baseline.ts",
    "bun scripts/check-slow-tests-baseline.ts",
    "bun scripts/check-lifecycle-map.ts",
    "bun scripts/check-changelog.ts",
    "bun scripts/check-audit-fit.ts",
    "bun scripts/change-areas.ts --check",
    "bun scripts/check-generated-files.ts",
    "bun scripts/review-risk.ts --check",
    "bun scripts/check-roadmap.ts",
    "bun scripts/check-plugin.ts",
    "bun scripts/check-skill-runtime-forms.ts",
    "bun scripts/check-skill-shell-neutrality.ts",
    "bun scripts/check-voice.ts",
  ]);
});

test("the hub protocol compatibility stage runs the check and blocks on failure", async () => {
  const { CHECKS } = await import("./gates.ts");
  const { checkHubProtocolCompat } = await import(
    "./check-hub-protocol-compat.ts"
  );
  const stage = CHECKS.find(
    ({ name }) => name === "bun scripts/check-hub-protocol-compat.ts",
  );
  const runs: unknown = stage && "check" in stage ? stage.check : null;
  expect(runs).toBe(checkHubProtocolCompat);
  // On a root lacking any release snapshots, the gate fails closed (exit 1).
  const empty = mkdtempSync(join(tmpdir(), "jig-hub-compat-gate-"));
  try {
    expect(await checkHubProtocolCompat(empty)).toBe(1);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("gates.ts loads cleanly when packages/protocol/generated/ is absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-gates-no-gen-"));
  try {
    const preload = join(dir, "block-generated.ts");
    writeFileSync(
      preload,
      `import { plugin } from "bun";
plugin({
  name: "block-protocol-generated",
  setup(build) {
    build.onResolve({ filter: /generated\\/contract/ }, (args) => {
      throw new Error("forbidden static import before generate: " + args.path);
    });
  },
});\n`,
    );
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--preload",
        preload,
        "-e",
        `await import(${JSON.stringify(join(import.meta.dir, "gates.ts"))});`,
      ],
      { cwd: join(import.meta.dir, "..") },
    );
    expectSpawnExit(run, 0, "gates.ts without generated");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the changelog stage runs the changelog check on the repository", async () => {
  // gates.test.ts checks the rules on a fixture; this stage is where Jig's own
  // changelog and notes are checked, in the CI checks leg.
  const { CHECKS } = await import("./gates.ts");
  const { checkChangelog } = await import("./check-changelog.ts");
  const stage = CHECKS.find(
    ({ name }) => name === "bun scripts/check-changelog.ts",
  );
  const runs: unknown = stage && "check" in stage ? stage.check : null;
  expect(runs).toBe(checkChangelog);
});

test("the website sync stage rejects malformed records without Git history", async () => {
  const { CHECKS } = await import("./gates.ts");
  const stage = CHECKS.find(
    ({ name }) => name === "bun scripts/check-website-sync-record.ts",
  );
  if (!stage || !("check" in stage))
    throw new Error("Missing website sync check");
  const root = mkdtempSync(join(tmpdir(), "jig-website-sync-gate-"));
  try {
    mkdirSync(join(root, "website"));
    const path = join(root, "website/content-sync.yaml");
    const commit = "1".repeat(40);
    writeFileSync(path, `commit: ${commit}\n`);
    expect(await stage.check(root)).toBe(1);
    const script = join(process.cwd(), "scripts/check-website-sync-record.ts");
    expectSpawnExit(
      Bun.spawnSync([process.execPath, script], { cwd: root }),
      1,
      "check-website-sync-record malformed record",
    );
    writeFileSync(path, `commit: ${commit}\ndate: "2026-01-01"\n`);
    expect(await stage.check(root)).toBe(0);
    expectSpawnExit(
      Bun.spawnSync([process.execPath, script], { cwd: root }),
      0,
      "check-website-sync-record valid record",
    );
    rmSync(path);
    mkdirSync(path);
    expect(await stage.check(root)).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the checks and tests parts each prepare the protocol", async () => {
  const { plan, partOf, PART_ENV, testStage } = await import("./gates.ts");
  const test = testStage(["suite/**"], () => []);
  const full = plan(false, test).map((stage) => stage.name);
  const checks = plan(false, test, "checks").map((stage) => stage.name);
  const tests = plan(false, test, "tests").map((stage) => stage.name);
  expect(tests).toEqual([
    "bun run --cwd packages/protocol generate",
    test.name,
  ]);
  expect(checks).toEqual(full.filter((stage) => stage !== test.name));
  // The fast set is the same whatever part is named.
  expect(plan(true, test, "tests")).toEqual(plan(true, test));
  expect(partOf({})).toBeUndefined();
  expect(partOf({ [PART_ENV]: "" })).toBeUndefined();
  expect(partOf({ [PART_ENV]: "checks" })).toBe("checks");
  expect(partOf({ [PART_ENV]: "tests" })).toBe("tests");
  // A misspelling is refused, not read as "run nothing".
  for (const bad of ["test", "Tests", " tests", "all"])
    expect(() => partOf({ [PART_ENV]: bad })).toThrow(PART_ENV);
});

test("a run names its part in the closing line", async () => {
  const { summary } = await import("./gates.ts");
  const green = [{ name: "bun run lint", status: 0 }];
  expect(summary(green, false, "tests")).toBe("tests gates passed");
  expect(summary(green, false, "checks")).toBe("checks gates passed");
  expect(summary(green, false)).toBe("all gates passed");
});

// The layered configuration reader takes its home from the environment it is
// given, so the tests hand it the isolated one the preload set up.
const launch = {
  JIG_LAUNCH: "20260101T000000Z-abcdef12",
  JIG_HOME: process.env.JIG_HOME,
};

function git(cwd: string, ...args: string[]): void {
  const child = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, env: withoutLeakyGitEnv(process.env) },
  );
  expectSpawnExit(child, 0, `git ${args.join(" ")}`);
}

/** A repository whose one change, against origin/main, is `lib/thing.ts`. */
function changedRepository(config: string): string {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatch-gates-"));
  roots.push(root);
  const files: Record<string, string> = {
    ".config/jig.yaml": config,
    "lib/thing.ts": "export const thing = 1;\n",
    "lib/thing.test.ts": "",
    "lib/plain.test.ts": 'import { thing } from "./thing.ts";\n',
    "lib/bare.test.ts": 'import { thing } from "./thing";\n',
    "other/late.test.ts": 'await import("../lib/thing.ts");\n',
    "other/dynamic.test.ts": "await import('../lib/' + name);\n",
    "other/prefix.test.ts": "await import('../lib/thing.ts' + suffix);\n",
    "other/dollar.test.ts": "await import('../lib/$cost.ts');\n",
    "other/escaped.test.ts": 'await import("../lib/\\u0074hing.ts");\n',
    "other/widget.test.ts": 'import "../lib/widget";\n',
    "lib/$cost.ts": "export const cost = 1;\n",
    "lib/widget/index.tsx": "export const widget = 1;\n",
    "other/template.test.ts": `await import(\`../lib/thing.ts\${suffix}\`);\n`,
    "other/unrelated.test.ts": 'import { x } from "./x.ts";\n',
    "website/site.test.ts": 'import { thing } from "../lib/thing.ts";\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(root, "lib/thing.ts"), "export const thing = 2;\n");
  writeFileSync(join(root, "lib/$cost.ts"), "export const cost = 2;\n");
  writeFileSync(
    join(root, "lib/widget/index.tsx"),
    "export const widget = 2;\n",
  );
  return root;
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("a dispatch launch runs the targeted form only where the setting is on", async () => {
  const { gateRun, omittedDispatchChecks, testStage } = await import(
    "./gates.ts"
  );
  const on = changedRepository("gates:\n  dispatch_fast: true\n");
  const off = changedRepository("gates:\n  command: bun run gates\n");
  const full = testStage([], () => []).name;
  const names = (run: { stages: { name: string }[] }) =>
    run.stages.map((stage) => stage.name);
  const targeted = gateRun(false, undefined, on, launch);
  expect(targeted.dispatch).toBe(true);
  expect(names(targeted)).not.toContain(full);
  expect(names(targeted)).toContain("bun run audit");
  expect(names(targeted)).toContain("bun run quality --changed-only");
  expect(names(targeted)).not.toContain("bun run packages");
  expect(omittedDispatchChecks(targeted.stages)).toBe(
    "CI checks omitted: bun run deadcode, bun run quality, bun run build, bun run packages",
  );
  const expectedWorkers = process.platform === "win32" ? 1 : 4;
  expect(targeted.stages.at(-1)?.name).toBe(
    `bun scripts/test.ts --parallel=${expectedWorkers} --timeout 60000 ./lib/bare.test.ts ./lib/plain.test.ts ./lib/thing.test.ts ./other/dollar.test.ts ./other/escaped.test.ts ./other/late.test.ts ./other/prefix.test.ts ./other/template.test.ts ./other/widget.test.ts`,
  );
  for (const run of [
    gateRun(false, undefined, off, launch),
    gateRun(false, undefined, on, {}),
    gateRun(false, undefined, on, { JIG_LAUNCH: "drive-pr 14 driver 2" }),
    gateRun(false, undefined, on, {
      JIG_LAUNCH: "drive-pr 14 driver 2",
      JIG_DISPATCHED_FROM: "a person",
      JIG_HOME: launch.JIG_HOME,
    }),
    gateRun(false, undefined, on, { ...launch, CI: "true" }),
  ]) {
    expect(run.dispatch).toBe(false);
    expect(names(run)).toContain(full);
  }
  expect(gateRun(true, undefined, on, launch).dispatch).toBe(false);
  expect(gateRun(false, "checks", on, launch).dispatch).toBe(false);
});

/** The words a POSIX shell reads `line` as. */
function shellWords(line: string): string[] {
  const done = Bun.spawnSync(["sh", "-c", `printf '%s\\n' ${line}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(done, 0, "sh");
  return done.stdout.toString().split("\n").slice(0, -1);
}

/** When the test's tab opens, on its fixed clock. */
const OPENED = 1_800_000_000_000;

/**
 * The environment a drive's pass gets when `session` arms the drive in an
 * Orca terminal tab: the variables the tab's command sets in the tab's fresh
 * login shell (which inherits none of the session's), then the launch
 * variables the driver hands its passes.
 */
async function tabPassEnv(
  session: Record<string, string | undefined>,
): Promise<Record<string, string | undefined>> {
  const { arm } = await import(
    "../packages/harness/src/skills/drive-pr/lib/arm.ts"
  );
  const { passLaunchEnv } = await import(
    "../plugin/shared/launched-session.ts"
  );
  const typed: string[] = [];
  const answer = await arm(
    {
      request: { pr: "42", tree: "/work/tree", forward: [] },
      setting: { value: "tab", source: "the test" },
      model: { model: "sonnet", source: "the test" },
      passArgs: { words: [], source: "the test" },
      env: { CLAUDECODE: "1", ORCA_CLI_COMMAND: "orca", ...session },
      platform: "linux",
    },
    {
      orca: async (_orca, args) => {
        typed.push(args[args.indexOf("--command") + 1] ?? "");
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { terminal: { handle: "term_1" } },
          }),
          stderr: "",
        };
      },
      // No drive before the tab opens; the tab's drive once it has.
      liveDrive: async () =>
        typed.length === 0
          ? null
          : {
              pid: 1,
              worktree: "/work/tree",
              started: isoFromMs(OPENED),
              log: null,
              model: "sonnet",
              permissionMode: null,
              targetedChecks: null,
              doctor: null,
            },
      now: () => OPENED,
      sleep: async () => undefined,
      confirmMs: 1_000,
      pollMs: 1,
      runTab: async () => undefined,
    },
  );
  expect(answer.report.status).toBe("armed");
  const words = shellWords(typed[0] ?? "");
  const tab: Record<string, string | undefined> = {
    JIG_HOME: process.env.JIG_HOME,
  };
  for (const word of words.slice(words.indexOf("env") + 1)) {
    if (word === "bun") break;
    const at = word.indexOf("=");
    if (at > 0) tab[word.slice(0, at)] = word.slice(at + 1);
  }
  return { ...tab, ...passLaunchEnv(tab, "42", 1) };
}

test("a drive a dispatched session arms in a tab runs its passes on the targeted form", async () => {
  const { gateRun } = await import("./gates.ts");
  const on = changedRepository("gates:\n  dispatch_fast: true\n");
  const dispatched = await tabPassEnv({ JIG_LAUNCH: launch.JIG_LAUNCH });
  // The pass reports the launch it reported before: the driver's own.
  expect(dispatched.JIG_LAUNCH).toBe("drive-pr 42 driver 1");
  expect(gateRun(false, undefined, on, dispatched).dispatch).toBe(true);
  const byHand = await tabPassEnv({});
  expect(byHand.JIG_LAUNCH).toBe("drive-pr 42 driver 1");
  expect(byHand.JIG_DISPATCHED_FROM).toBeUndefined();
  expect(gateRun(false, undefined, on, byHand).dispatch).toBe(false);
});

test("the configuration layers decide the targeted form, the environment last", async () => {
  const { gateRun, testStage } = await import("./gates.ts");
  const on = changedRepository("gates:\n  dispatch_fast: true\n");
  const full = testStage([], () => []).name;
  const names = (run: { stages: { name: string }[] }) =>
    run.stages.map((stage) => stage.name);
  // An environment false overrides the repository's true.
  const envOff = gateRun(false, undefined, on, {
    ...launch,
    JIG__GATES__DISPATCH_FAST: "false",
  });
  expect(envOff.dispatch).toBe(false);
  expect(names(envOff)).toContain(full);
  // JIG_OVERLAY names the repository file that is read.
  const alternate = join(on, "alternate.yaml");
  writeFileSync(alternate, "gates:\n  dispatch_fast: false\n");
  const overlaid = gateRun(false, undefined, on, {
    ...launch,
    JIG_OVERLAY: alternate,
  });
  expect(overlaid.dispatch).toBe(false);
  expect(names(overlaid)).toContain(full);
  // Neither override leaves the opted-in default behind.
  expect(gateRun(false, undefined, on, launch).dispatch).toBe(true);
});

test("the targeted tests take a worker-sized lock share, without the line's variables", async () => {
  const { dispatchPlan } = await import("./gates.ts");
  const single = dispatchPlan(
    ["scripts/example.test.ts"],
    {
      JIG_LAUNCH: launch.JIG_LAUNCH,
      JIG_DISPATCHED_FROM: launch.JIG_LAUNCH,
      DRIVE_PR_TARGET: "14",
      PATH: "/bin",
    },
    { platform: "linux" },
  ).at(-1);
  expect(single).toMatchObject({
    command: [
      "scripts/test.ts",
      "--parallel=1",
      "--timeout",
      "60000",
      "./scripts/example.test.ts",
    ],
    env: { PATH: "/bin", LOCK_RUN_COST: "1" },
  });
  expect(Object.keys((single as { env: object }).env).sort()).toEqual([
    "LOCK_RUN_COST",
    "PATH",
  ]);
  const triple = dispatchPlan(
    ["scripts/a.test.ts", "scripts/b.test.ts", "scripts/c.test.ts"],
    { PATH: "/bin" },
    { platform: "linux" },
  ).at(-1);
  expect(triple).toMatchObject({
    command: [
      "scripts/test.ts",
      "--parallel=3",
      "--timeout",
      "60000",
      "./scripts/a.test.ts",
      "./scripts/b.test.ts",
      "./scripts/c.test.ts",
    ],
    env: { PATH: "/bin", LOCK_RUN_COST: "3" },
  });
});

test("the website's tests run only where its dependencies are installed", async () => {
  const { dispatchTestPaths } = await import("./dispatch-gates.ts");
  const root = changedRepository("gates:\n  dispatch_fast: true\n");
  const without = dispatchTestPaths(root);
  expect(without.tests).not.toContain("website/site.test.ts");
  expect(without.leftToCi).toBe(1);
  mkdirSync(join(root, "website/node_modules"), { recursive: true });
  expect(dispatchTestPaths(root).tests).toContain("website/site.test.ts");
});

test("a selection that fails could not check, and the other stages still run", async () => {
  const { dispatchPlan, gateRun, runStages } = await import("./gates.ts");
  const root = changedRepository("gates:\n  dispatch_fast: true\n");
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  const run = gateRun(false, undefined, root, launch);
  expect(run.dispatch).toBe(true);
  expect(run.stages.map((stage) => stage.name)).toEqual([
    ...dispatchPlan([], launch).map((stage) => stage.name),
    "dispatch test selection",
  ]);
  const last = run.stages.at(-1);
  if (!last) throw new Error("the run has no stages");
  expect(await runStages([last], root)).toEqual([
    { name: "dispatch test selection", status: 2 },
  ]);
});

test("a catalog the gates cannot read leaves the test stage unable to check, and the named test paths reach it", async () => {
  const { gateRun, runStages, SKIP_SEPARATE_ENV, TEST_PATHS_ENV } =
    await import("./gates.ts");
  // This repository has no change-area catalog to name the separate suites.
  const root = changedRepository("gates:\n  command: bun run gates\n");
  const unreadable = gateRun(false, "tests", root, {
    [SKIP_SEPARATE_ENV]: "1",
  });
  expect(unreadable.dispatch).toBe(false);
  const test = unreadable.stages.find((stage) => stage.name === "bun run test");
  if (!test) throw new Error("the run has no test stage");
  expect("check" in test).toBe(true);
  expect(await runStages([test], root)).toEqual([
    { name: "bun run test", status: 2 },
  ]);
  const confined = gateRun(false, "tests", root, {
    [TEST_PATHS_ENV]: "./lib/ ./other/late.test.ts",
  });
  expect(confined.stages.map((stage) => stage.name)).toContain(
    "bun run test ./lib/ ./other/late.test.ts",
  );
});

test("an unscannable test counts as reached rather than being silently dropped", async () => {
  const { dispatchTestPaths } = await import("./dispatch-gates.ts");
  const root = changedRepository("gates:\n  dispatch_fast: true\n");
  writeFileSync(join(root, "other/broken.test.ts"), "const = ;\n");
  git(root, "add", "other/broken.test.ts");
  git(root, "commit", "-qm", "an unchanged test the parser cannot read");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(root, "lib/thing.ts"), "export const thing = 3;\n");
  expect(dispatchTestPaths(root).tests).toContain("other/broken.test.ts");
});

test("a change that selects no test adds no test stage", async () => {
  const { dispatchPlan, plan, testStage } = await import("./gates.ts");
  const quick = plan(
    true,
    testStage([], () => []),
  ).map((stage) => stage.name);
  expect(dispatchPlan([], {}).map((stage) => stage.name)).toEqual([
    ...quick,
    "bun run audit",
    "bun run quality --changed-only",
  ]);
  expect(
    dispatchPlan([], {}, { packages: true }).map((stage) => stage.name),
  ).toEqual([
    ...quick,
    "bun run audit",
    "bun run quality --changed-only",
    "bun run packages",
  ]);
});

test("targeted gates select changed tests, nearby tests and reached tests", async () => {
  const { selectDispatchTests } = await import("./dispatch-gates.ts");
  expect(
    selectDispatchTests(
      [
        "plugin/example/lib/run.ts",
        "scripts/gates-plan.test.ts",
        "scripts/deleted.test.ts",
      ],
      [
        "plugin/example/__tests__/run.test.ts",
        "plugin/example/__tests__/run-timeout.test.ts",
        "plugin/example/__tests__/launch.test.ts",
        "plugin/example/__tests__/session.test.ts",
        "plugin/example/__tests__/fixtures/run.test.ts",
        "plugin/other/__tests__/run.test.ts",
        "scripts/gates-plan.test.ts",
      ],
      ["plugin/example/__tests__/session.test.ts"],
    ),
  ).toEqual({
    tests: [
      "plugin/example/__tests__/run-timeout.test.ts",
      "plugin/example/__tests__/run.test.ts",
      "plugin/example/__tests__/session.test.ts",
      "scripts/gates-plan.test.ts",
    ],
    leftToCi: 0,
  });
});

test("the limit keeps changed tests first, then nearby ones, then reached tests", async () => {
  const { selectDispatchTests } = await import("./dispatch-gates.ts");
  const reached = ["a", "b", "c", "d"].map((name) => `t/${name}.test.ts`);
  const select = (limit: number) =>
    selectDispatchTests(
      ["lib/run.ts", "t/z.test.ts"],
      [...reached, "t/z.test.ts", "lib/run.test.ts"],
      reached,
      limit,
    );
  expect(select(3)).toEqual({
    tests: ["lib/run.test.ts", "t/a.test.ts", "t/z.test.ts"],
    leftToCi: 3,
  });
  expect(select(1)).toEqual({ tests: ["t/z.test.ts"], leftToCi: 5 });
});

test("a command stage runs with exactly the environment it names", async () => {
  const { runStages } = await import("./gates.ts");
  const probe = [
    "-e",
    "process.exit(process.env.STAGE_PROBE === '1' && !process.env.PATH ? 0 : 1)",
  ];
  const [named, unnamed] = await runStages(
    [
      { name: "named", command: probe, env: { STAGE_PROBE: "1" } },
      { name: "unnamed", command: probe },
    ],
    import.meta.dir,
  );
  // Each stage's output goes straight to this run's own.
  const exit = (status = -1) => ({
    exitCode: status,
    stdout: null,
    stderr: null,
  });
  expect([named?.status, unnamed?.status]).toEqual([0, 1]);
  expectSpawnExit(exit(named?.status), 0, "named");
  expectSpawnExit(exit(unnamed?.status), 1, "unnamed");
});

test.skipIf(availableParallelism() < 2)(
  "runStages preserves stage order and fail-closed verdicts across concurrent stages",
  async () => {
    const { runStages, verdict } = await import("./gates.ts");
    const dir = mkdtempSync(join(tmpdir(), "jig-gates-runner-"));
    roots.push(dir);
    const started = join(dir, "slow-started");
    const observed = join(dir, "observed");
    const waitFor = (path: string) => `
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(${JSON.stringify(path)})) {
        if (Date.now() >= deadline) {
          console.error("missing handshake marker", ${JSON.stringify(path)});
          process.exit(1);
        }
        await Bun.sleep(10);
      }
    `;
    const outcomes = await runStages(
      [
        {
          name: "slow-pass",
          command: [
            "-e",
            `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(started)}, ""); ${waitFor(observed)}`,
          ],
        },
        {
          // The slow stage cannot pass until this stage sees its start marker.
          name: "overlap-witness",
          command: [
            "-e",
            `const fs = require("node:fs"); ${waitFor(started)} fs.writeFileSync(${JSON.stringify(observed)}, "overlap");`,
          ],
        },
        { name: "fast-fail", command: ["-e", "process.exit(1);"] },
        {
          name: "throws",
          check: () => {
            throw new Error("boom");
          },
        },
        { name: "check-pass", check: () => 0 },
      ],
      dir,
    );
    expect(readFileSync(observed, "utf8")).toBe("overlap");
    expect(outcomes).toEqual([
      { name: "slow-pass", status: 0 },
      { name: "overlap-witness", status: 0 },
      { name: "fast-fail", status: 1 },
      { name: "throws", status: 2 },
      { name: "check-pass", status: 0 },
    ]);
    expect(verdict(outcomes)).toBe(1);
  },
  20_000,
);

test("the protocol generate stage runs alone before the stages that read its output", async () => {
  const { runStages } = await import("./gates.ts");
  const dir = mkdtempSync(join(tmpdir(), "jig-gates-prepare-"));
  roots.push(dir);
  const prepared = join(dir, "prepared");
  const outcomes = await runStages(
    [
      {
        name: "bun run --cwd packages/protocol generate",
        command: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(prepared)}, "done");`,
        ],
      },
      {
        name: "scanner",
        command: [
          "-e",
          `process.exit(require("node:fs").existsSync(${JSON.stringify(prepared)}) ? 0 : 1);`,
        ],
      },
    ],
    dir,
  );
  expect(outcomes).toEqual([
    { name: "bun run --cwd packages/protocol generate", status: 0 },
    { name: "scanner", status: 0 },
  ]);
});

test("withRepoFilesCache memoizes snapshots inside its scope and stays live outside", async () => {
  const { repoFiles, withRepoFilesCache } = await import("../lib/files.ts");
  const dir = mkdtempSync(join(tmpdir(), "jig-files-cache-"));
  roots.push(dir);
  writeFileSync(join(dir, "a.txt"), "a\n");
  const inside = withRepoFilesCache(() => {
    const first = repoFiles(dir);
    first.push("mutated-by-caller");
    writeFileSync(join(dir, "b.txt"), "b\n");
    return { first, second: repoFiles(dir) };
  });
  expect(inside.second).toEqual(["a.txt"]);
  expect(repoFiles(dir)).toEqual(["a.txt", "b.txt"]);
});

test("withImportGraphCache memoizes graphs inside its scope and stays live outside", async () => {
  const { repositoryGraph, withImportGraphCache } = await import(
    "./import-graph.ts"
  );
  const dir = mkdtempSync(join(tmpdir(), "jig-graph-cache-"));
  roots.push(dir);
  const retiring = "plugin/dispatch/lib/state.ts";
  mkdirSync(join(dir, "plugin/shared"), { recursive: true });
  mkdirSync(join(dir, "plugin/dispatch/lib"), { recursive: true });
  writeFileSync(
    join(dir, "plugin/shared/a.ts"),
    'import { s } from "../dispatch/lib/state.ts";\nexport const a = s;\n',
  );
  writeFileSync(join(dir, retiring), "export const s = 1;\n");
  const inside = withImportGraphCache(() => {
    const first = repositoryGraph(dir).map((edge) => edge.from);
    writeFileSync(
      join(dir, "plugin/shared/b.ts"),
      'import { s } from "../dispatch/lib/state.ts";\nexport const b = s;\n',
    );
    return { first, second: repositoryGraph(dir).map((edge) => edge.from) };
  });
  expect(inside.first).toEqual(["plugin/shared/a.ts"]);
  expect(inside.second).toEqual(inside.first);
  expect(repositoryGraph(dir).map((edge) => edge.from)).toEqual([
    "plugin/shared/a.ts",
    "plugin/shared/b.ts",
  ]);
});
