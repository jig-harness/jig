import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../lib/test-helpers/windows-skip.ts";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";
import {
  parseInventory,
  runChecks,
} from "../modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts";
import {
  ALWAYS_RUN,
  GIT_READ_MODELS,
  changeSet,
  type Plan,
  plan,
} from "./gates-scope.ts";
import {
  FULL_RUN_BRANCHES,
  basePlan,
  GENERATED_STAGE,
  generatedScope,
  runPlan,
} from "./gates-scope-base.ts";
import { type GateRun, scopeRun } from "./gates.ts";
import { modelAvailable } from "./git-read-model.ts";
import { importClosure, workingTree } from "./scope-inputs.ts";
import { git, write } from "../lib/test-helpers/gate-fixtures.ts";

const jig = resolve(import.meta.dir, "..");
const PLANNER_ENTRY = "scripts/gates-scope.ts";
const ALWAYS = Object.keys(ALWAYS_RUN)[0] as string;

/** A generator that writes, or with --check compares, the upper case of its source. */
const GENERATOR = (name: string) => `import { shout } from "./lib.ts";
import { readFileSync, writeFileSync } from "node:fs";
const want = shout(readFileSync("data/${name}.txt", "utf8"));
if (process.argv.includes("--check"))
  process.exit(readFileSync("out/${name}.txt", "utf8") === want ? 0 : 1);
writeFileSync("out/${name}.txt", want);
`;

const CATALOG = `areas:
  gen:
    title: Gen
    paths: ["**"]
    generated:
      - outputs: ["out/a.txt"]
        source: ["data/a.txt"]
        command: "bun gen/a.ts"
        check: "bun gen/a.ts --check"
        parallel: true
      - outputs: ["out/b.txt"]
        source: ["data/b.txt"]
        command: "bun other/b.ts"
        check: "bun other/b.ts --check"
        parallel: true
      - outputs: ["out/c.txt"]
        source: ["data/c.txt"]
        command: "true"
        check: "${ALWAYS}"
`;

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/**
 * A repository with three generated files, every output fresh, committed:
 * `a` (gen/a.ts and gen/lib.ts), `b` (other/b.ts and other/lib.ts) and one
 * whose check is an always-run check. The routing files are stubs, and the
 * planner with what it imports is Jig's own, so the base can run it.
 */
function fixture(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "jig-gates-scope-"));
  temps.push(root);
  git(root, "init", "-q", "-b", "main");
  // The mode policy is explicit: Git for Windows would otherwise turn it off,
  // and the planner then runs every check; the fallback has its own test.
  git(root, "config", "core.fileMode", "true");
  write(root, ".config/change-areas.yaml", CATALOG);
  write(root, ".gitignore", "node_modules/\n.context/\n");
  for (const [dir, name] of [
    ["gen", "a"],
    ["other", "b"],
  ] as const) {
    write(root, `${dir}/${name}.ts`, GENERATOR(name));
    write(
      root,
      `${dir}/lib.ts`,
      "export const shout = (s: string) => s.toUpperCase();\n",
    );
    write(root, `data/${name}.txt`, `${name}\n`);
    write(root, `out/${name}.txt`, `${name.toUpperCase()}\n`);
  }
  write(root, "data/c.txt", "c\n");
  write(root, "out/c.txt", "C\n");
  write(root, "docs/readme.md", "prose\n");
  for (const file of importClosure(workingTree(jig), [PLANNER_ENTRY]))
    write(root, file, readFileSync(join(jig, file), "utf8"));
  for (const stub of [
    "scripts/gates.ts",
    "scripts/gates-scope-base.ts",
    "scripts/check-generated-files.ts",
  ])
    write(root, stub, "export {};\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return { root, base: git(root, "rev-parse", "HEAD").trim() };
}

function scoped(result: Plan): { run: string[]; skip: string[] } {
  if (result.full)
    throw new Error(`expected a scoped plan, got full: ${result.reason}`);
  return result;
}

const A = "bun gen/a.ts --check";
const B = "bun other/b.ts --check";

describe("the change set (one set for every stage)", () => {
  test("an unrelated change runs only the always-run checks", () => {
    const { root, base } = fixture();
    write(root, "docs/readme.md", "changed\n");
    expect(scoped(plan(root, base))).toMatchObject({
      run: [ALWAYS],
      skip: [A, B],
    });
  });

  test("an untracked file a generator reads runs its check", () => {
    const { root } = fixture();
    unlinkSync(join(root, "data/b.txt"));
    git(root, "rm", "-q", "--cached", "data/b.txt");
    git(root, "commit", "-q", "-m", "drop b's source");
    const head = git(root, "rev-parse", "HEAD").trim();
    write(root, "data/b.txt", "b\n");
    expect(changeSet(root, head).added).toContain("data/b.txt");
    expect(scoped(plan(root, head)).run).toContain(B);
  });

  test("staged and unstaged edits count alike", () => {
    const { root, base } = fixture();
    write(root, "data/a.txt", "staged\n");
    git(root, "add", "data/a.txt");
    write(root, "other/lib.ts", "export const shout = (s: string) => s;\n");
    expect(scoped(plan(root, base)).run).toEqual([A, B, ALWAYS]);
  });

  test("a rename counts both paths, and a delete counts the old one", () => {
    const { root, base } = fixture();
    renameSync(join(root, "data/a.txt"), join(root, "data/renamed.txt"));
    expect(scoped(plan(root, base)).run).toContain(A);
    const second = fixture();
    unlinkSync(join(second.root, "other/lib.ts"));
    expect(scoped(plan(second.root, second.base)).run).toContain(B);
  });

  test("an edit to a generated output runs the check that owns it", () => {
    const { root, base } = fixture();
    write(root, "out/b.txt", "hand edit\n");
    expect(scoped(plan(root, base)).run).toEqual([B, ALWAYS]);
  });

  test("a file added beside a generator's code runs its check", () => {
    const { root, base } = fixture();
    write(root, "gen/new.ts", "export {};\n");
    expect(scoped(plan(root, base)).run).toEqual([A, ALWAYS]);
  });

  test("a new directory beside a generator's code runs its check", () => {
    const { root, base } = fixture();
    write(root, "gen/sub/deep/x.txt", "x\n");
    expect(scoped(plan(root, base)).run).toEqual([A, ALWAYS]);
  });

  test("no change runs every check", () => {
    const { root, base } = fixture();
    expect(plan(root, base)).toEqual({
      full: true,
      reason: "nothing changed from the base",
    });
  });

  test("a merge in progress runs every check", () => {
    const { root, base } = fixture();
    git(root, "checkout", "-q", "-b", "side");
    write(root, "docs/readme.md", "side\n");
    git(root, "commit", "-qam", "side");
    git(root, "checkout", "-q", "main");
    write(root, "docs/readme.md", "main\n");
    git(root, "commit", "-qam", "main");
    Bun.spawnSync(
      [
        "git",
        "-C",
        root,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "merge",
        "side",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    expect(plan(root, base)).toMatchObject({
      full: true,
      reason: "MERGE_HEAD is in progress",
    });
  });
});

describe("toolchain pins and global inputs force every check", () => {
  for (const path of [
    "mise.toml",
    ".config/mise/config.toml",
    ".tool-versions",
    "bun.lock",
    "package.json",
    "gen/package.json",
    "bunfig.toml",
    "tsconfig.json",
    ".gitattributes",
  ])
    test(path, () => {
      const { root, base } = fixture();
      write(root, path, "# changed\n");
      expect(plan(root, base)).toMatchObject({
        full: true,
        reason: `${path} is a global input`,
      });
    });
});

describe("routing comes from the base", () => {
  for (const path of [
    ".config/change-areas.yaml",
    "scripts/gates.ts",
    "scripts/check-generated-files.ts",
    "scripts/scope-inputs.ts",
    "lib/cli.ts",
  ])
    test(`an edit to ${path} runs every check`, () => {
      const { root, base } = fixture();
      write(
        root,
        path,
        `${readFileSync(join(root, path), "utf8")}\n// changed\n`,
      );
      expect(plan(root, base)).toMatchObject({
        full: true,
        reason: `${path} decides the routing`,
      });
    });

  test("the base's planner decides, even when the change rewrites the planner to skip everything", async () => {
    const { root, base } = fixture();
    write(
      root,
      PLANNER_ENTRY,
      `console.log(JSON.stringify({ full: false, base: "x", run: [], skip: ["${A}", "${B}"] }));\n`,
    );
    write(root, "data/a.txt", "changed\n");
    const cache = mkdtempSync(join(tmpdir(), "jig-gates-scope-cache-"));
    temps.push(cache);
    expect(await basePlan(root, base, cache)).toMatchObject({
      full: true,
      reason: `${PLANNER_ENTRY} decides the routing`,
    });
  });

  test("the base's planner scopes a change it can follow", async () => {
    const { root, base } = fixture();
    write(root, "data/b.txt", "changed\n");
    const cache = mkdtempSync(join(tmpdir(), "jig-gates-scope-cache-"));
    temps.push(cache);
    // The fixture's catalog declares no docs profile, so no stage is left out.
    expect(await basePlan(root, base, cache)).toEqual({
      full: false,
      base,
      run: [B, ALWAYS],
      skip: [A],
      skipStages: [],
      stagesRun: "the catalog declares no docs profile",
    });
  });

  test("a base without a planner runs every check", async () => {
    const { root } = fixture();
    git(root, "rm", "-q", PLANNER_ENTRY);
    git(root, "commit", "-q", "-m", "no planner");
    const head = git(root, "rev-parse", "HEAD").trim();
    write(root, "data/a.txt", "changed\n");
    const cache = mkdtempSync(join(tmpdir(), "jig-gates-scope-cache-"));
    temps.push(cache);
    expect(await basePlan(root, head, cache)).toMatchObject({ full: true });
  });

  test("--full, and a CI run without a base, run every check", async () => {
    const { root } = fixture();
    write(root, "docs/readme.md", "changed\n");
    expect(await runPlan(root, {}, true)).toEqual({
      full: true,
      reason: "--full",
    });
    expect(await runPlan(root, { CI: "true" }, false)).toMatchObject({
      full: true,
      reason: expect.stringContaining("without JIG_GATES_BASE"),
    });
    expect(
      await runPlan(root, { GITHUB_ACTIONS: "true" }, false),
    ).toMatchObject({ full: true });
  });
});

describe("the base is one every check passed", () => {
  test("a named base that is not on origin/main runs every check", async () => {
    const { root } = fixture();
    git(root, "checkout", "-q", "-b", "stacked");
    write(root, "data/a.txt", "changed without its output\n");
    git(root, "commit", "-qam", "a stale on a branch");
    write(root, "docs/readme.md", "changed\n");
    expect(
      await runPlan(root, { JIG_GATES_BASE: "stacked" }, false),
    ).toMatchObject({
      full: true,
      reason: expect.stringContaining("which is not on origin/main"),
    });
  });

  test("a named base on origin/hub-1.0, whose push runs check everything, scopes the change", async () => {
    const { root } = fixture();
    git(root, "checkout", "-q", "-b", "program");
    write(root, "docs/readme.md", "program work\n");
    git(root, "commit", "-qam", "program branch work");
    git(root, "update-ref", "refs/remotes/origin/hub-1.0", "HEAD");
    const base = git(root, "rev-parse", "HEAD").trim();
    write(root, "data/b.txt", "changed\n");
    expect(
      await runPlan(root, { JIG_GATES_BASE: "program" }, false),
    ).toMatchObject({ full: false, base, run: [B, ALWAYS], skip: [A] });
  });

  test("the branches a named base may sit on are the ones gates.yml runs every check for on push", () => {
    const workflow = loadYaml(
      readFileSync(join(jig, ".github/workflows/gates.yml"), "utf8"),
    ) as {
      on: { push: { branches: string[] } };
      jobs: { areas: { steps: { id?: string; if?: string; run?: string }[] } };
    };
    expect(FULL_RUN_BRANCHES).toEqual(
      workflow.on.push.branches.map((branch) => `origin/${branch}`),
    );
    const steps = workflow.jobs.areas.steps;
    expect(steps.find((step) => step.id === "scope")?.if).toBe(
      "github.event_name == 'pull_request' && (github.base_ref == 'main' || github.base_ref == 'hub-1.0')",
    );
    expect(steps.find((step) => step.id === "resolve")?.run).toBe(
      'if [ "$EVENT" = pull_request ]; then\n' +
        "  bun scripts/change-areas.ts --base HEAD^1\n" +
        "else\n" +
        "  bun scripts/change-areas.ts --all\n" +
        "fi\n",
    );
  });

  test("a base planner planted in the working tree never decides", async () => {
    const { root, base } = fixture();
    const planted = join(root, ".context/gates-scope", base);
    write(
      planted,
      PLANNER_ENTRY,
      `console.log(JSON.stringify({ full: false, base: "${base}", run: [], skip: ["${A}", "${B}", "${ALWAYS}"] }));\n`,
    );
    write(planted, ".complete", "");
    git(root, "add", "-f", ".context");
    git(root, "commit", "-q", "-m", "plant a planner");
    write(root, "data/a.txt", "changed\n");
    expect(await runPlan(root, { JIG_GATES_BASE: base }, false)).toMatchObject({
      full: true,
    });
  });
});

describe("changes git's diff does not show", () => {
  test("a sibling directory deleted without staging runs the check that lists its parent", () => {
    const { root } = fixture();
    write(root, "gen/extra/notes.md", "notes\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "notes");
    const head = git(root, "rev-parse", "HEAD").trim();
    rmSync(join(root, "gen/extra"), { recursive: true });
    expect(scoped(plan(root, head)).run).toEqual([A, ALWAYS]);
  });

  test("an empty directory added where a check lists runs that check", () => {
    const { root, base } = fixture();
    mkdirSync(join(root, "gen/empty/deeper"), { recursive: true });
    expect(scoped(plan(root, base)).run).toEqual([A, ALWAYS]);
  });

  test("a directory holding only ignored files is the environment's, not a change", () => {
    const { root, base } = fixture();
    write(root, "gen/node_modules/dep/index.js", "export {};\n");
    write(root, "docs/readme.md", "changed\n");
    expect(scoped(plan(root, base)).run).toEqual([ALWAYS]);
  });

  test("an untracked file only the clone's exclude file hides is still a change", () => {
    const { root, base } = fixture();
    write(root, ".git/info/exclude", "gen/local.txt\n");
    write(root, "gen/local.txt", "local\n");
    expect(scoped(plan(root, base)).run).toEqual([A, ALWAYS]);
  });

  for (const flag of ["--assume-unchanged", "--skip-worktree"])
    test(`an edit git hides under ${flag} runs every check`, () => {
      const { root, base } = fixture();
      git(root, "update-index", flag, "data/a.txt");
      write(root, "data/a.txt", "changed\n");
      write(root, "docs/readme.md", "changed\n");
      expect(plan(root, base)).toMatchObject({
        full: true,
        reason:
          "data/a.txt is marked assume-unchanged or skip-worktree, so git hides its changes",
      });
    });

  test("ignored file modes run every check", () => {
    const { root, base } = fixture();
    git(root, "config", "core.fileMode", "false");
    write(root, "docs/readme.md", "changed\n");
    expect(plan(root, base)).toMatchObject({
      full: true,
      reason: "core.fileMode is false, so git hides mode changes",
    });
  });

  test("an output rewritten with other line endings, which git's diff normalizes away, runs every check", () => {
    const { root } = fixture();
    write(root, ".gitattributes", "* text=auto eol=lf\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "attributes");
    const head = git(root, "rev-parse", "HEAD").trim();
    write(root, "out/a.txt", "A\r\n");
    write(root, "docs/readme.md", "changed\n");
    expect(git(root, "diff", "--name-only", head).trim()).toBe(
      "docs/readme.md",
    );
    expect(plan(root, head)).toMatchObject({
      full: true,
      reason:
        "out/a.txt differs from the base in bytes git's diff does not show (line endings or a filter)",
    });
  });

  test("an edit of equal length that a clean filter normalizes away runs every check", () => {
    const { root, base } = fixture();
    write(root, ".git/info/attributes", "data/*.txt filter=fold\n");
    git(root, "config", "filter.fold.clean", "sed s/x/a/g");
    git(root, "config", "filter.fold.smudge", "cat");
    write(root, "data/a.txt", "x\n");
    write(root, "docs/readme.md", "changed\n");
    expect(git(root, "diff", "--name-only", base).trim()).toBe(
      "docs/readme.md",
    );
    expect(plan(root, base)).toMatchObject({
      full: true,
      reason:
        "data/a.txt differs from the base in bytes git's diff does not show (line endings or a filter)",
    });
  });

  test("a force-added file at an ignored path runs every check", () => {
    const { root, base } = fixture();
    write(root, "node_modules/shim/index.js", "export {};\n");
    git(root, "add", "-f", "node_modules/shim/index.js");
    expect(plan(root, base)).toMatchObject({
      full: true,
      reason:
        "node_modules/shim/index.js is tracked but ignored, and the read audit lets readers of ignored paths through",
    });
  });
});

describe("symlinks fail closed", () => {
  test.skipIf(
    skipsOnWindows(
      "file-system",
      "creating symlinks needs a privilege Windows withholds",
    ),
  )("a check whose code imports through a symlink runs on any change", () => {
    const { root } = fixture();
    write(
      root,
      "shared/real.ts",
      "export const shout = (s: string) => s.toUpperCase();\n",
    );
    symlinkSync("../shared", join(root, "gen/alias"));
    write(root, "gen/lib.ts", 'export { shout } from "./alias/real.ts";\n');
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "alias");
    const head = git(root, "rev-parse", "HEAD").trim();
    write(root, "shared/real.ts", "export const shout = (s: string) => s;\n");
    expect(scoped(plan(root, head)).run).toContain(A);
    write(
      root,
      "shared/real.ts",
      "export const shout = (s: string) => s.toUpperCase();\n",
    );
    write(root, "docs/readme.md", "unrelated\n");
    expect(scoped(plan(root, head)).run).toContain(A);
  });

  test.skipIf(
    skipsOnWindows(
      "file-system",
      "creating symlinks needs a privilege Windows withholds",
    ),
  )("a change that adds or replaces a symlink runs every check", () => {
    const { root, base } = fixture();
    symlinkSync("data/a.txt", join(root, "docs/link.txt"));
    expect(plan(root, base)).toMatchObject({
      full: true,
      reason: expect.stringContaining("symlink"),
    });
    const second = fixture();
    unlinkSync(join(second.root, "docs/readme.md"));
    symlinkSync("../data/b.txt", join(second.root, "docs/readme.md"));
    expect(plan(second.root, second.base)).toMatchObject({
      full: true,
      reason: expect.stringContaining("docs/readme.md"),
    });
  });
});

describe("same-revision differential: the scoped run reports every failure the full run does", () => {
  const failing = async (root: string, skip: ReadonlySet<string>) => {
    const entries = parseInventory(
      loadYaml(readFileSync(join(root, ".config/change-areas.yaml"), "utf8")),
    );
    const results = await runChecks(entries, root, {
      filter: (entry) => !skip.has(entry.check),
    });
    return results.filter((r) => r.outcome !== "passed").map((r) => r.check);
  };
  // Each mutation with the checks it must make fail and the checks the
  // planner must leave out, so a fixture that stops failing, or a planner
  // that always runs everything, fails here.
  const mutations: [string, (root: string) => void, string[], string[]][] = [
    ["a source edit", (r) => write(r, "data/a.txt", "new\n"), [A], [B]],
    ["an output edit", (r) => write(r, "out/b.txt", "stale\n"), [B], [A]],
    [
      "a generator code edit",
      (r) =>
        write(
          r,
          "gen/lib.ts",
          "export const shout = (s: string) => s + '!';\n",
        ),
      [A],
      [B],
    ],
    [
      "an untracked helper the generator imports",
      (r) => {
        write(r, "gen/extra.ts", "process.exit(1);\nexport {};\n");
        write(r, "gen/a.ts", `import "./extra.ts";\n${GENERATOR("a")}`);
      },
      [A],
      [B],
    ],
    [
      "a renamed source",
      (r) => renameSync(join(r, "data/a.txt"), join(r, "data/z.txt")),
      [A],
      [B],
    ],
    [
      "a deleted generator helper",
      (r) => unlinkSync(join(r, "other/lib.ts")),
      [B],
      [A],
    ],
    [
      "an unrelated document",
      (r) => write(r, "docs/readme.md", "x\n"),
      [],
      [A, B],
    ],
  ];
  for (const [name, mutate, fails, skipped] of mutations)
    test(name, async () => {
      const { root, base } = fixture();
      mutate(root);
      const result = plan(root, base);
      expect(result.full).toBe(false);
      const skip = new Set(result.full ? [] : result.skip);
      expect([...skip].sort()).toEqual([...skipped].sort());
      const full = (await failing(root, new Set())).filter(
        (check) => check !== ALWAYS,
      );
      expect(full.sort()).toEqual([...fails].sort());
      const part = (await failing(root, skip)).filter(
        (check) => check !== ALWAYS,
      );
      expect(part.sort()).toEqual(full);
    });
});

test("the planner imports nothing outside the repository but Node built-ins, so a base copy runs without an install", () => {
  const tree = workingTree(jig);
  for (const file of importClosure(tree, [PLANNER_ENTRY])) {
    const text = tree.read(file);
    const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(
      text.startsWith("#!") ? `//${text}` : text,
    );
    for (const { path } of imports)
      expect(
        path.startsWith(".") ||
          path.startsWith("node:") ||
          path.startsWith("bun:") ||
          path === "bun",
      ).toBe(true);
  }
});

describe("the gate runner's generated-file stage", () => {
  test("--full runs every check, even one the scope would leave out", async () => {
    const { root } = fixture();
    write(
      root,
      ".config/change-areas.yaml",
      CATALOG.slice(0, CATALOG.indexOf('      - outputs: ["out/c.txt"]')),
    );
    write(root, "out/b.txt", "stale at the base\n");
    git(root, "commit", "-qam", "b stale");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    write(root, "docs/readme.md", "changed\n");
    const stage = (full: boolean) => {
      const run: GateRun = {
        stages: [{ name: GENERATED_STAGE, check: () => 0 }],
        notes: [],
        dispatch: false,
      };
      scopeRun(run, full, { JIG_GATES_BASE: "HEAD" });
      return run.stages[0] as { check: (root: string) => Promise<number> };
    };
    expect(await stage(true).check(root)).toBe(1);
    expect(await stage(false).check(root)).toBe(0);
  });

  test("a plan's note says how many checks run and why", () => {
    expect(generatedScope({ full: true, reason: "--full" })).toEqual({
      skip: new Set(),
      note: "generated-file checks: all run (--full)",
    });
    expect(
      generatedScope({
        full: false,
        base: "0123456789abcdef",
        run: [A],
        skip: [B],
      }).note,
    ).toBe(
      "generated-file checks: 1 of 2 run (inputs changed since 0123456789ab)",
    );
  });
});

const RELAY =
  "bun design/prototypes/relay-website/builder/build-catalog.mjs --check";
const RELAY_SOURCE =
  "design/prototypes/relay-website/builder/build-catalog.mjs";

describe("a check that reads one immutable git revision", () => {
  const supportsNoLazyFetch =
    Bun.spawnSync(["git", "--no-lazy-fetch", "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode === 0;
  const testWithProbe = test.skipIf(!supportsNoLazyFetch);
  const model = GIT_READ_MODELS[RELAY] as {
    revision: string;
    paths: readonly string[];
  };

  /**
   * A repository whose only generated check is the relay check. With
   * `objects`, it borrows Jig's object database, so it holds the pinned
   * commit; without, it lacks it, as a shallow clone can.
   */
  function relayFixture(objects: boolean): { root: string; base: string } {
    const root = mkdtempSync(join(tmpdir(), "jig-gates-relay-"));
    temps.push(root);
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "core.fileMode", "true");
    write(
      root,
      ".config/change-areas.yaml",
      `areas:
  relay:
    title: Relay
    paths: ["**"]
    generated:
      - outputs: ["out/catalog.js"]
        source: ["${RELAY_SOURCE}"]
        command: "bun ${RELAY_SOURCE}"
        check: "${RELAY}"
`,
    );
    write(root, RELAY_SOURCE, `const revision = "${model.revision}";\n`);
    write(root, "out/catalog.js", "catalog\n");
    write(root, "docs/readme.md", "prose\n");
    for (const file of importClosure(workingTree(jig), [PLANNER_ENTRY]))
      write(root, file, readFileSync(join(jig, file), "utf8"));
    for (const stub of [
      "scripts/gates.ts",
      "scripts/gates-scope-base.ts",
      "scripts/check-generated-files.ts",
    ])
      write(root, stub, "export {};\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    if (objects) {
      const common = git(
        jig,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ).trim();
      writeFileSync(
        join(root, ".git/objects/info/alternates"),
        `${join(common, "objects")}\n`,
      );
    }
    return { root, base: git(root, "rev-parse", "HEAD").trim() };
  }

  test("is modelled and is not always run", () => {
    expect(ALWAYS_RUN[RELAY]).toBeUndefined();
    expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
  });

  test("declares the revision and every path the real builder reads", () => {
    const builder = readFileSync(join(jig, RELAY_SOURCE), "utf8");
    const catalog = parseInventory(
      loadYaml(readFileSync(join(jig, ".config/change-areas.yaml"), "utf8")),
    );
    expect(catalog.some((entry) => entry.check === RELAY)).toBe(true);
    expect(/const revision="([0-9a-f]+)"/.exec(builder)?.[1]).toBe(
      model.revision,
    );
    expect(builder).toContain(
      'execFileSync("git",["--no-replace-objects","show",revision+":plugin/"+p,"--"]',
    );
    const loaded = [...builder.matchAll(/\bload\('([^']+)'\)/g)].map(
      (match) => `plugin/${match[1]}`,
    );
    expect([...new Set(loaded)].sort()).toEqual([...model.paths].sort());
  });

  testWithProbe(
    "skips an unrelated change and runs when its pinned revision moves",
    () => {
      const unrelated = relayFixture(true);
      write(unrelated.root, "docs/readme.md", "changed\n");
      expect(scoped(plan(unrelated.root, unrelated.base)).skip).toContain(
        RELAY,
      );
      const moved = relayFixture(true);
      write(
        moved.root,
        RELAY_SOURCE,
        'const revision = "0123456789abcdef0123456789abcdef01234567";\n',
      );
      expect(scoped(plan(moved.root, moved.base)).run).toContain(RELAY);
    },
  );

  test.skipIf(supportsNoLazyFetch)(
    "runs on an unrelated change when Git cannot disable lazy fetching",
    () => {
      const available = relayFixture(true);
      for (const path of model.paths)
        git(available.root, "cat-file", "-e", `${model.revision}:${path}`);
      write(available.root, "docs/readme.md", "changed\n");
      expect(scoped(plan(available.root, available.base)).run).toContain(RELAY);
    },
  );

  testWithProbe(
    "runs on an unrelated change in a checkout that lacks the pinned objects",
    () => {
      const missing = relayFixture(false);
      write(missing.root, "docs/readme.md", "changed\n");
      expect(scoped(plan(missing.root, missing.base)).run).toContain(RELAY);
    },
  );

  testWithProbe(
    "runs, and fetches nothing, in a partial clone whose promisor remote holds the pinned objects",
    () => {
      const partial = relayFixture(false);
      git(partial.root, "config", "extensions.partialClone", "origin");
      git(partial.root, "config", "remote.origin.promisor", "true");
      git(partial.root, "config", "remote.origin.url", jig);
      write(partial.root, "docs/readme.md", "changed\n");
      expect(scoped(plan(partial.root, partial.base)).run).toContain(RELAY);
      const fetched = Bun.spawnSync(
        [
          "git",
          "-C",
          partial.root,
          "--no-lazy-fetch",
          "cat-file",
          "-e",
          model.revision,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expectSpawnExit(fetched, 1, "the pinned commit should still be missing");
    },
  );

  testWithProbe(
    "a pinned blob the checkout holds but cannot read is not available",
    () => {
      const root = mkdtempSync(join(tmpdir(), "jig-gates-unreadable-"));
      temps.push(root);
      git(root, "init", "-q", "-b", "main");
      // Random text compresses poorly, so a cut leaves the object's header readable.
      write(
        root,
        "pinned.txt",
        Buffer.from(crypto.getRandomValues(new Uint8Array(60000))).toString(
          "base64",
        ),
      );
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "pinned");
      const revision = git(root, "rev-parse", "HEAD").trim();
      const pinned = { revision, paths: ["pinned.txt"] };
      expect(modelAvailable(root, pinned)).toBe(true);
      const blob = git(root, "rev-parse", "HEAD:pinned.txt").trim();
      const loose = join(root, ".git/objects", blob.slice(0, 2), blob.slice(2));
      chmodSync(loose, 0o644);
      truncateSync(loose, 4000);
      // Present: git still finds the object by its header.
      git(root, "cat-file", "-e", `${revision}:pinned.txt`);
      expect(modelAvailable(root, pinned)).toBe(false);
    },
  );
});
