import { afterAll, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { outermost, ownTestDirs } from "./area-validation.ts";
import { CATALOG, validDocument } from "./change-areas.ts";
import { gateRun, plan, testStage } from "./gates.ts";

// The residual tools area's own test directories, read from the catalog, in
// the order the gate set runs them.
const TOOLS_TESTS = outermost(
  ownTestDirs(validDocument(join(import.meta.dir, "..")).areas.tools),
).map((dir) => `./${dir}`);

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(root: string, ...args: string[]) {
  const child = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root, env: withoutLeakyGitEnv(process.env) },
  );
  expectSpawnExit(child, 0, args.join(" "));
}

function put(root: string, file: string, text = "export {};\n") {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

/** Move the named profile to the front of the catalog's `profiles:` order. */
function firstProfile(root: string, name: string) {
  const path = join(root, CATALOG);
  const text = readFileSync(path, "utf8");
  const match = text.match(/^profiles:\n([\s\S]*?)(?=^areas:)/m);
  if (!match) throw new Error("the catalog has no profiles block");
  const entries = (match[1] as string).split(/^(?= {2}\S)/m);
  const first = entries.find((entry) => entry.startsWith(`  ${name}:`));
  if (!first) throw new Error(`the catalog has no ${name} profile`);
  writeFileSync(
    path,
    text.replace(
      match[0],
      `profiles:\n${[first, ...entries.filter((e) => e !== first)].join("")}`,
    ),
  );
}

/**
 * Add a generator to `area` whose `source` globs match `source`, so a change
 * there seeds the area without matching any of its `paths`.
 */
function addGeneratedSource(
  root: string,
  area: string,
  source: string,
  output: string,
) {
  const path = join(root, CATALOG);
  const text = readFileSync(path, "utf8");
  const block = new RegExp(
    `^( {2}${area}:\\n(?:(?! {2}\\S).*\\n)*?)(?= {4}validation:\\n)`,
    "m",
  );
  expect(text).toMatch(block);
  writeFileSync(
    path,
    text.replace(
      block,
      `$1    generated:\n      - outputs: ["${output}"]\n` +
        `        source: ["${source}"]\n        command: "true"\n        check: "true"\n`,
    ),
  );
}

function fixture(deepest?: string, firstProfileName?: string) {
  const root = mkdtempSync(join(tmpdir(), "manual-gates-"));
  roots.push(root);
  put(root, ".config/jig.yaml", "gates:\n  dispatch_fast: false\n");
  copyFileSync(join(import.meta.dir, "..", CATALOG), join(root, CATALOG));
  if (deepest !== undefined) {
    const path = join(root, CATALOG);
    writeFileSync(
      path,
      readFileSync(path, "utf8")
        .replace(
          /^( {2})(["']?)deep\2(:.*)$/m,
          (_, indent: string, quote: string, rest: string) =>
            `${indent}${quote}${deepest}${quote}${rest}`,
        )
        .replace(
          /profile: (["']?)deep\1/g,
          (_, quote: string) => `profile: ${quote}${deepest}${quote}`,
        ),
    );
  }
  if (firstProfileName !== undefined) firstProfile(root, firstProfileName);
  put(root, "README.md", "old");
  put(root, "plugin/gc/bunfig.toml");
  put(root, "scripts/example.test.ts");
  put(root, "tools/herdr/example.test.ts");
  put(root, "tools/formal/example.test.ts");
  put(root, "tools/drive-pr/example.test.ts");
  put(root, "bunfig.toml", '[test]\npreload = ["./scripts/common.ts"]\n');
  put(root, "scripts/common.ts", 'import "./preloaded";');
  put(root, "scripts/preloaded.ts");
  git(root, "init", "-q");
  writeFileSync(join(root, ".git", "excludes"), "");
  git(root, "config", "core.excludesFile", join(root, ".git", "excludes"));
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

const names = (run: ReturnType<typeof gateRun>) =>
  run.stages.map((s) => s.name);
const testNames = (run: ReturnType<typeof gateRun>) =>
  names(run).filter((n) => n.startsWith("bun run test"));
const testCommand = (run: ReturnType<typeof gateRun>) => {
  const tests = run.stages.filter((s) => s.name.startsWith("bun run test"));
  expect(tests).toHaveLength(1);
  const stage = tests[0];
  if (!stage || !("command" in stage))
    throw new Error("the test stage is not a command");
  return stage.command;
};
const full = (run: ReturnType<typeof gateRun>) => {
  const explicit = gateRun(false, undefined, ".", {}, true);
  expect(names(run)).toEqual(names(explicit));
  expect(testCommand(run)).toEqual(testCommand(explicit));
};

test("a manual docs change runs the fast checks without an empty test command", () => {
  const root = fixture();
  put(root, "README.md", "new");
  const run = gateRun(false, undefined, root, {});
  expect(names(run)).toEqual(
    plan(
      true,
      testStage([], () => []),
    ).map((s) => s.name),
  );
  expect(run.notes.join(" ")).toContain("docs");
});

test("manual gates include branch commits, staged deletions, edits and untracked files", () => {
  const root = fixture();
  put(root, "tools/herdr/added.ts");
  git(root, "add", ".");
  git(root, "commit", "-qm", "tool");
  git(root, "rm", "-q", "scripts/example.test.ts");
  put(root, "README.md", "changed");
  put(root, "tools/drive-pr/new.ts");
  const run = gateRun(false, undefined, root, {
    JIG_LAUNCH: "drive-pr 42 driver 1",
  });
  expect(run.dispatch).toBe(false);
  expect(run.notes.join(" ")).toContain("docs");
  expect(names(run)).toContain("bun run quality");
  expect(names(run)).toContain("bun run build");
  const tests = testNames(run);
  expect(tests).toHaveLength(1);
  // The drive-pr change implies the formal area; both areas' own tests sort
  // among the tools area's.
  expect(tests).toEqual([
    [
      "bun run test ./scripts/",
      ...[...TOOLS_TESTS, "./tools/drive-pr/", "./tools/formal/"].sort(),
    ].join(" "),
  ]);
});

test("manual gates do not select a deleted test outside the selected areas", () => {
  const root = fixture();
  put(root, "design/example.spec.ts");
  git(root, "add", ".");
  git(root, "commit", "-qm", "design test");
  git(root, "rm", "-q", "design/example.spec.ts");
  put(root, "README.md", "changed");
  // The deletion may retire a test, so only the proof obligations' own
  // tests run; the deleted file and its directory are not selected.
  expect(testNames(gateRun(false, undefined, root, {}))).toEqual([
    "bun run test ./tools/formal/",
  ]);
});

test("manual gates retain a staged path hidden by a later worktree edit", () => {
  const root = fixture();
  put(root, "scripts/example.test.ts", "export const staged = true;\n");
  git(root, "add", "scripts/example.test.ts");
  put(root, "scripts/example.test.ts");
  put(root, "README.md", "changed");
  expect(testNames(gateRun(false, undefined, root, {}))).toEqual([
    "bun run test ./scripts/ ./tools/formal/",
  ]);
});

/** An integration branch one change ahead of `main`, and a docs edit on top. */
function integrationBranchFixture(config?: string) {
  const root = fixture();
  if (config !== undefined) put(root, ".config/jig.yaml", config);
  put(root, "tools/formal/integration.ts");
  git(root, "add", ".");
  git(root, "commit", "-qm", "integration branch work");
  git(root, "update-ref", "refs/remotes/origin/hub-1.0", "HEAD");
  put(root, "README.md", "changed");
  return root;
}

const noUserLayer = { JIG_USER_LAYER: "off" };

test("manual gates diff against origin/main when no base is named", () => {
  const root = integrationBranchFixture();
  expect(testNames(gateRun(false, undefined, root, noUserLayer))).toEqual([
    "bun run test ./tools/formal/",
  ]);
});

test("manual gates diff against the base DRIVE_PR_BASE_BRANCH names", () => {
  const root = integrationBranchFixture();
  const run = gateRun(false, undefined, root, {
    ...noUserLayer,
    DRIVE_PR_BASE_BRANCH: "hub-1.0",
  });
  expect(testNames(run)).toEqual([]);
  expect(run.notes.join(" ")).toContain("docs");
});

test("manual gates diff against the base repository.base_branch names", () => {
  const root = integrationBranchFixture(
    "gates:\n  dispatch_fast: false\nrepository:\n  base_branch: hub-1.0\n",
  );
  const run = gateRun(false, undefined, root, noUserLayer);
  expect(testNames(run)).toEqual([]);
  expect(run.notes.join(" ")).toContain("docs");
});

test("manual gates name the resolved base when nothing changed against it", () => {
  const root = fixture();
  git(root, "update-ref", "refs/remotes/origin/hub-1.0", "HEAD");
  const run = gateRun(false, undefined, root, {
    ...noUserLayer,
    DRIVE_PR_BASE_BRANCH: "hub-1.0",
  });
  expect(run.notes.join(" ")).toContain(
    "no changes against refs/remotes/origin/hub-1.0",
  );
});

test("the touched area's suites run once, even with nested directories", () => {
  const root = fixture();
  // The tools area's own tests reach over tools/formal/, the formal area's.
  const path = join(root, CATALOG);
  const text = readFileSync(path, "utf8");
  // The tools area's ownTests value, in any scalar form: on its own line or
  // folded over the more-indented lines after it.
  const tools =
    /^( {2}tools:\n(?:(?! {2}\S).*\n)*? {6}ownTests:)[^\n]*(?:\n {8,}[^\n]*)*/m;
  expect(text).toMatch(tools);
  // ./tools/ encloses two separate suites, and the catalog rejects an own-test
  // directory overlapping another area's separate suite, so the fixture runs
  // those suites with the rest.
  const separate =
    /^( {2}(?:tools-procedures|drive-pr):\n(?:(?! {2}\S).*\n)*?) {6}separateSuite: true\n(?: {6}narrowReach: true\n)?/gm;
  expect(text.match(separate)).toHaveLength(2);
  writeFileSync(
    path,
    text.replace(tools, '$1 "bun run test ./tools/"').replace(separate, "$1"),
  );
  git(root, "commit", "-qam", "nest the tools tests");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  put(root, "tools/herdr/new.ts");
  put(root, "tools/formal/new.ts");
  const tests = testNames(gateRun(false, undefined, root, {}));
  expect(tests).toHaveLength(1);
  expect(tests).toEqual(["bun run test ./tools/"]);
});

test("a test outside the touched areas that depends on the change runs too", () => {
  const root = fixture();
  put(root, "tools/herdr/shared.ts");
  put(
    root,
    "design/uses-shared.test.ts",
    'import "../tools/herdr/shared.ts";\n',
  );
  git(root, "add", ".");
  git(root, "commit", "-qm", "a dependent test");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  put(root, "tools/herdr/shared.ts", "export const changed = true;\n");
  expect(testNames(gateRun(false, undefined, root, {}))).toEqual([
    ["bun run test", ...TOOLS_TESTS, "./design/uses-shared.test.ts"].join(" "),
  ]);
});

test("a changed test under a docs path still runs across discovery forms", () => {
  const root = fixture();
  for (const [file, targets] of [
    ["design/new.test.ts", "./tools/formal/ ./design/new.test.ts"],
    ["design/new.spec.ts", "./tools/formal/ ./design/new.spec.ts"],
    ["design/new_test.js", "./tools/formal/ ./design/new_test.js"],
    ["design/new_spec.tsx", "./tools/formal/ ./design/new_spec.tsx"],
  ] as const) {
    put(root, file);
    expect(testNames(gateRun(false, undefined, root, {}))).toEqual([
      `bun run test ${targets}`,
    ]);
    rmSync(join(root, file));
  }
});

test("an executable path with only docs coverage runs the full set", () => {
  const root = fixture();
  put(root, "design/prototype.ts");
  full(gateRun(false, undefined, root, {}));
});

test("a generator's source does not make a docs-only executable tested", () => {
  const root = fixture();
  addGeneratedSource(
    root,
    "tools-design",
    "design/prototype.ts",
    "tools/design/generated.txt",
  );
  git(root, "commit", "-qam", "declare the generator");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  put(root, "design/prototype.ts");
  const run = gateRun(false, undefined, root, {});
  full(run);
  expect(run.notes).toContain(
    "manual gates: full run (an executable file has only documentation coverage)",
  );
});

test("an executable matched only as a generator source runs the full manual gates", () => {
  const root = fixture();
  addGeneratedSource(
    root,
    "modules",
    "generate-docs.ts",
    "modules/generated.md",
  );
  git(root, "commit", "-qam", "declare the generator");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  put(root, "generate-docs.ts");
  const run = gateRun(false, undefined, root, {});
  full(run);
  expect(run.notes).toContain(
    "manual gates: full run (an executable file has only documentation coverage)",
  );
});

test("a catalog with no declared validation profile runs the full manual gates", () => {
  const root = fixture();
  const path = join(root, CATALOG);
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(
      /^profiles:\n(?:.*\n)*?(?=^areas:)/m,
      "",
    ),
  );
  git(root, "commit", "-qam", "drop the profiles");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  put(root, "README.md", "new");
  const run = gateRun(false, undefined, root, {});
  full(run);
  expect(run.notes).toContain(
    "manual gates: full run (the catalog declares no validation profile)",
  );
});

test("an untracked workflow file runs the full manual gates for the deepest profile", () => {
  const root = fixture("whole");
  put(root, ".github/workflows/test.yml", "name: test\n");
  const run = gateRun(false, undefined, root, {});
  full(run);
  expect(testNames(run)).toHaveLength(1);
  expect(run.notes).toContain(
    "manual gates: full run (the change selects the whole profile)",
  );
  expect(run.notes.join(" ")).not.toContain("test startup");
});

test("an executable file with docs-only coverage beside a tested area runs the full manual gates", () => {
  const root = fixture();
  put(root, "design/prototype.ts");
  put(root, "tools/herdr/added.ts");
  const run = gateRun(false, undefined, root, {});
  full(run);
  expect(testNames(run)).toHaveLength(1);
  expect(run.notes).toContain(
    "manual gates: full run (an executable file has only documentation coverage)",
  );
});

test.skipIf(process.platform === "win32")(
  "a backslash-named executable file with docs coverage runs the full manual gates",
  () => {
    const root = fixture();
    put(root, "design\\prototype.ts");
    full(gateRun(false, undefined, root, {}));
  },
);

test("a tested area whose profile is the shallowest still runs its own suite", () => {
  const root = fixture(undefined, "area");
  put(root, "tools/herdr/added.ts");
  expect(testNames(gateRun(false, undefined, root, {}))).toEqual([
    ["bun run test", ...TOOLS_TESTS].join(" "),
  ]);
});

test("editing a broad plugin file without own tests runs the full manual gates", () => {
  const root = fixture();
  put(root, "plugin/gc/bunfig.toml", "export const edited = true;\n");
  const run = gateRun(false, undefined, root, {});
  full(run);
  expect(testNames(run)).toHaveLength(1);
  expect(run.notes).toContain(
    "manual gates: full run (the change selects the deep profile)",
  );
  expect(run.notes.join(" ")).not.toContain("test startup");
});

test("combining a workflow change with a tested area still runs the full manual gates", () => {
  const root = fixture();
  put(root, ".github/workflows/test.yml", "name: test\n");
  put(root, "tools/herdr/added.ts");
  const run = gateRun(false, undefined, root, {});
  full(run);
  expect(testNames(run)).toHaveLength(1);
  expect(run.notes).toContain(
    "manual gates: full run (the change selects the deep profile)",
  );
});

test("no diff, unknown, deep, shared startup change or unavailable base keeps full coverage", () => {
  const root = fixture();
  full(gateRun(false, undefined, root, {}));
  for (const file of ["unknown.xyz", "package.json", "scripts/common.ts"]) {
    put(root, file, "export const x = 1;");
    full(gateRun(false, undefined, root, {}));
    rmSync(join(root, file));
    if (file.startsWith("scripts/")) git(root, "restore", file);
  }
  put(root, "README.md", "new");
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  full(gateRun(false, undefined, root, {}));
});

test("a deleted transitive startup dependency keeps full coverage", () => {
  const root = fixture();
  git(root, "rm", "-q", "scripts/preloaded.ts");
  put(root, "README.md", "changed");
  full(gateRun(false, undefined, root, {}));
});

test("an inherited Bun preload keeps full coverage", () => {
  const root = fixture();
  put(root, "README.md", "changed");
  full(
    gateRun(false, undefined, root, {
      BUN_OPTIONS: "--preload=./scripts/preloaded.ts",
    }),
  );
  full(
    gateRun(false, undefined, root, {
      BUN_OPTIONS: "-r ./scripts/preloaded.ts",
    }),
  );
});

test("manual scoping respects explicit modes, CI, and a dispatched opt-out", () => {
  const root = fixture();
  put(root, "README.md", "new");
  full(gateRun(false, undefined, root, {}, true));
  full(gateRun(false, undefined, root, { CI: "true" }));
  full(
    gateRun(false, undefined, root, {
      JIG_LAUNCH: "20260101T000000Z-abcdef12",
    }),
  );
  expect(
    testNames(
      gateRun(false, undefined, root, { JIG_GATES_TEST_PATHS: "./tools/" }),
    )[0],
  ).toContain("./tools/");
  expect(
    testNames(
      gateRun(false, undefined, root, { JIG_GATES_TEST_SHARD: "1/2" }),
    )[0],
  ).toContain("--shard=1/2");
  expect(testNames(gateRun(true, undefined, root, {}))).toEqual([]);
  const testsPart = gateRun(false, "tests", root, {});
  expect(testNames(testsPart)).toHaveLength(1);
  expect(names(testsPart)).toEqual([
    "bun run --cwd packages/protocol generate",
    ...testNames(testsPart),
  ]);
});

test("explicit separate-suite exclusion cannot accidentally run the full suite", () => {
  const root = fixture();
  put(root, "tools/drive-pr/new.ts");
  const run = gateRun(false, undefined, root, {
    JIG_GATES_SKIP_SEPARATE_SUITES: "1",
  });
  expect(testNames(run)).toEqual([]);
  expect(names(run)).toContain("bun run quality");
});

test("an invalid catalog cannot narrow a run", () => {
  const root = fixture();
  put(root, CATALOG, "areas: {}");
  full(gateRun(false, undefined, root, {}));
});

test("the full override takes precedence over a dispatcher launch", () => {
  const root = fixture();
  put(root, ".config/jig.yaml", "gates:\n  dispatch_fast: true\n");
  const env = {
    JIG_LAUNCH: "20260101T000000Z-abcdef12",
    JIG_HOME: process.env.JIG_HOME,
  };
  expect(gateRun(false, undefined, root, env).dispatch).toBe(true);
  full(gateRun(false, undefined, root, env, true));
});
