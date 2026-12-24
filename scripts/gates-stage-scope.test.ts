// The gate stages a docs-only change may leave out (STAGE_MODELS in
// scripts/gates-scope.ts): the base's planner decides, and the gate runner
// applies its answer and, under the read audit, holds each stage that runs
// to its input model.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { outsideDocs, type Plan, plan, STAGE_MODELS } from "./gates-scope.ts";
import { basePlan, GENERATED_STAGE, stageScope } from "./gates-scope-base.ts";
import { gateRun, type GateRun, scopeRun } from "./gates.ts";
import type { StageContext } from "./gates-runner.ts";
import {
  checkInputs,
  importClosure,
  isInput,
  workingTree,
} from "./scope-inputs.ts";
import { git, write } from "../lib/test-helpers/gate-fixtures.ts";

const jig = resolve(import.meta.dir, "..");
const BUILD = "bun run build";

const CATALOG = `profiles:
  docs:
    localChecks: ["true"]
    verificationChecks: ["true"]
  area:
    localChecks: ["true"]
    verificationChecks: ["true"]
areas:
  code:
    title: Code
    category: tooling
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ["tools/**", "scripts/**", "modules/**", "lib/**", "plugin/**", "src/**", "data/**", "out/**", ".config/**", "package.json", ".gitignore"]
    generated:
      - outputs: ["out/x.txt"]
        source: ["data/x.txt"]
        command: "true"
        check: "true"
  docs:
    title: Docs
    category: docs
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ["docs/**", "design/**"]
    validation:
      profile: docs
`;

/** A build that passes while the design helper it imports says so. */
const BUILD_SCRIPT = `// import.meta.main
import { ok } from "../design/lib.ts";
process.exit(ok() ? 0 : 1);
`;

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/**
 * A committed repository whose `bun run build` runs tools/build.ts, which
 * imports design/lib.ts, a file in the docs profile; docs/guide.md is a
 * document nothing reads, src/app.ts code the build never reads and
 * stray.txt a file no area claims. The planner with what it imports is Jig's own.
 */
function fixture(
  build = BUILD_SCRIPT,
  catalog = CATALOG,
): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "jig-stage-scope-"));
  temps.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "core.fileMode", "true");
  write(root, ".config/change-areas.yaml", catalog);
  write(root, ".gitignore", "node_modules/\n.context/\n");
  write(
    root,
    "package.json",
    `${JSON.stringify({ scripts: { build: "bun tools/build.ts" } })}\n`,
  );
  write(root, "tools/build.ts", build);
  write(root, "design/lib.ts", "export const ok = () => true;\n");
  write(root, "docs/guide.md", "prose\n");
  write(root, "src/app.ts", "export {};\n");
  write(root, "stray.txt", "x\n");
  write(root, "data/x.txt", "x\n");
  write(root, "out/x.txt", "x\n");
  for (const file of importClosure(workingTree(jig), [
    "scripts/gates-scope.ts",
  ]))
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

function skipped(result: Plan): string[] {
  if (result.full)
    throw new Error(`expected a scoped plan, got full: ${result.reason}`);
  return result.skipStages ?? [];
}

test("the build is the stage a docs change may leave out", () => {
  expect(STAGE_MODELS.map((model) => model.check)).toEqual([BUILD]);
});

describe("the planner leaves a stage out only for a docs change it reads none of", () => {
  test("a document the build never reads leaves the build out", () => {
    const { root, base } = fixture();
    write(root, "docs/guide.md", "changed\n");
    expect(skipped(plan(root, base))).toEqual([BUILD]);
  });

  test("a docs-profile file the build imports runs the build", () => {
    const { root, base } = fixture();
    write(root, "design/lib.ts", "export const ok = () => false;\n");
    expect(skipped(plan(root, base))).toEqual([]);
  });

  test("a document added beside a file the build imports runs the build", () => {
    const { root, base } = fixture();
    write(root, "design/notes.md", "new\n");
    expect(skipped(plan(root, base))).toEqual([]);
  });

  for (const [description, path, content] of [
    [
      "a code file the build never reads",
      "src/app.ts",
      "export const x = 1;\n",
    ],
    ["a file no area claims", "stray.txt", "y\n"],
  ] as const) {
    test(`${description}, edited beside a document, runs the build`, () => {
      const { root, base } = fixture();
      write(root, "docs/guide.md", "changed\n");
      write(root, path, content);
      expect(skipped(plan(root, base))).toEqual([]);
    });
  }

  test("a deleted file the build imports runs the build", () => {
    const { root, base } = fixture();
    rmSync(join(root, "design/lib.ts"));
    expect(skipped(plan(root, base))).toEqual([]);
  });

  test("a change outside the profile says why the build runs", () => {
    const { root, base } = fixture();
    write(root, "src/app.ts", "export const x = 1;\n");
    const result = plan(root, base);
    expect(result).toMatchObject({
      skipStages: [],
      stagesRun: "src/app.ts lies outside the docs profile",
    });
    expect(stageScope(result, BUILD)).toEqual({
      skip: false,
      note: "bun run build: runs (src/app.ts lies outside the docs profile)",
    });
  });

  test("an edit to the catalog or the gate scripts runs everything", () => {
    for (const path of [".config/change-areas.yaml", "scripts/gates.ts"]) {
      const { root, base } = fixture();
      write(root, "docs/guide.md", "changed\n");
      write(root, path, `${readFileSync(join(root, path), "utf8")}\n`);
      expect(plan(root, base).full).toBe(true);
    }
  });
});

describe("the runner reads the plan", () => {
  const scoped = {
    full: false as const,
    base: "0123456789abcdef",
    run: [],
    skip: [],
  };

  test("a base planner that predates stage models leaves the build running", () => {
    expect(stageScope(scoped, BUILD)).toEqual({ skip: false });
  });

  test("a plan that leaves the build out says so", () => {
    expect(stageScope({ ...scoped, skipStages: [BUILD] }, BUILD)).toEqual({
      skip: true,
      note: "bun run build: skipped (the change touches none of its inputs since 0123456789ab)",
    });
  });

  test("a full plan runs the build whatever it names", () => {
    expect(stageScope({ full: true, reason: "--full" }, BUILD)).toEqual({
      skip: false,
    });
  });

  test("a base planner whose stage answer is out of shape runs everything", async () => {
    const { root, base } = fixture();
    write(root, "docs/guide.md", "changed\n");
    const cache = mkdtempSync(join(tmpdir(), "jig-stage-scope-cache-"));
    temps.push(cache);
    const planner = join(cache, base, "scripts/gates-scope.ts");
    // A cached copy of the base's planner that answers skipStages as text.
    mkdirSync(dirname(planner), { recursive: true });
    writeFileSync(
      planner,
      `console.log(JSON.stringify({ full: false, base: "${base}", run: [], skip: [], skipStages: "${BUILD}" }));\n`,
    );
    writeFileSync(join(cache, base, ".complete"), "");
    expect(await basePlan(root, base, cache)).toEqual({
      full: true,
      reason: "the base planner answered out of shape",
    });
  });
});

describe("the docs profile", () => {
  const catalog = (yaml: string) => Bun.YAML.parse(yaml) as unknown;

  test("a path an area of a deeper profile also claims lies outside it", () => {
    expect(
      outsideDocs(
        catalog(`${CATALOG}  wide:\n    title: W\n    paths: ["docs/**"]\n`),
        ["docs/guide.md"],
      ),
    ).toBe("docs/guide.md lies outside the docs profile");
  });

  test("a catalog without the profile, or out of shape, leaves every path outside it", () => {
    expect(outsideDocs(catalog("areas: {a: {paths: ['**']}}"), ["x.md"])).toBe(
      "the catalog declares no docs profile",
    );
    expect(
      outsideDocs(catalog("profiles: {docs: {}}\nareas: [1]"), ["x.md"]),
    ).toBe("`areas` is not a mapping");
  });
});

/** The status of the build stage as the gate runner runs it, scoped or `--full`. */
async function buildStage(
  root: string,
  full: boolean,
  env: Record<string, string> = {},
  ctx?: StageContext,
): Promise<number> {
  const run: GateRun = {
    stages: [{ name: BUILD, command: ["run", "build"] }],
    notes: [],
    dispatch: false,
  };
  scopeRun(run, full, { JIG_GATES_BASE: "HEAD", ...env });
  const stage = run.stages[0] as {
    check: (root: string, ctx?: StageContext) => Promise<number>;
  };
  return await stage.check(root, ctx);
}

/** A build that passes only where the runner named the protocol prepared. */
const PREPARED_BUILD = `// import.meta.main
process.exit(process.env.JIG_PROTOCOL_PREPARED === "1" ? 0 : 3);
`;

const preparedContext: StageContext = {
  withSlot: (fn) => fn(),
  concurrency: 1,
  env: { ...process.env, JIG_PROTOCOL_PREPARED: "1" },
};

test("the scoped build runs with the environment the runner gives its commands", async () => {
  const { root } = fixture(PREPARED_BUILD);
  expect(await buildStage(root, true)).toBe(3);
  expect(await buildStage(root, true, {}, preparedContext)).toBe(0);
});

describe("same-revision differential: the scoped build fails wherever the full one does", () => {
  // Each mutation with whether the full run's build fails and whether the
  // planner leaves it out, so a fixture that stops failing, or a planner
  // that always runs it, fails here.
  const mutations: [string, (root: string) => void, boolean, boolean][] = [
    [
      "a document nothing reads",
      (r) => write(r, "docs/guide.md", "changed\n"),
      false,
      true,
    ],
    [
      "a docs-profile helper the build imports",
      (r) => write(r, "design/lib.ts", "export const ok = () => false;\n"),
      true,
      false,
    ],
    [
      "a code file the build imports beside a document",
      (r) => {
        write(r, "docs/guide.md", "changed\n");
        write(r, "tools/build.ts", "process.exit(1);\n");
      },
      true,
      false,
    ],
  ];
  for (const [name, mutate, fails, leftOut] of mutations)
    test(name, async () => {
      const { root, base } = fixture();
      mutate(root);
      expect(skipped(plan(root, base)).includes(BUILD)).toBe(leftOut);
      const full = await buildStage(root, true);
      expect(full !== 0).toBe(fails);
      expect(await buildStage(root, false)).toBe(full);
    });
});

test("--full runs the build even where the scope would leave it out", async () => {
  const { root } = fixture("process.exit(1);\n");
  write(root, "docs/guide.md", "changed\n");
  expect(await buildStage(root, false)).toBe(0);
  expect(await buildStage(root, true)).toBe(1);
});

test("manual full fallback keeps the build for executable docs paths", async () => {
  const { root } = fixture("process.exit(1);\n");
  write(root, "docs/example.js", "export {};\n");
  const env = { JIG_GATES_BASE: "HEAD" };
  const run = gateRun(false, undefined, root, env);
  expect(run.notes.join("\n")).toContain("only documentation coverage");
  scopeRun(run, false, env);
  const build = run.stages.find((stage) => stage.name === BUILD);
  if (!build || !("check" in build)) throw new Error("expected scoped build");
  expect(await build.check(root)).toBe(1);
});

test("an inherited preload keeps both the build and generated checks", async () => {
  const { root } = fixture(
    "process.exit(1);\n",
    CATALOG.replace('check: "true"', 'check: "false"'),
  );
  write(root, "docs/guide.md", "changed\n");
  const scoped = { JIG_GATES_BASE: "HEAD" };
  const preload = { ...scoped, BUN_OPTIONS: "--preload=setup.ts" };
  const manual = gateRun(false, undefined, root, preload);
  expect(manual.notes.join("\n")).toContain("inherited preload");
  const checks = gateRun(false, "checks", root, scoped);
  const checksWithPreload = gateRun(false, "checks", root, preload);
  for (const [run, env, status] of [
    [checks, scoped, 0],
    [manual, preload, 1],
    [checksWithPreload, preload, 1],
  ] as const) {
    scopeRun(run, false, env);
    for (const name of [BUILD, GENERATED_STAGE]) {
      const stage = run.stages.find((candidate) => candidate.name === name);
      if (!stage || !("check" in stage)) throw new Error(`expected ${name}`);
      expect(await stage.check(root)).toBe(status);
    }
  }
});

test("a malformed docs profile cannot authorize a build skip", () => {
  const { root, base } = fixture(
    BUILD_SCRIPT,
    CATALOG.replace(
      '  docs:\n    localChecks: ["true"]\n    verificationChecks: ["true"]\n',
      "  docs: null\n",
    ),
  );
  write(root, "docs/guide.md", "changed\n");
  expect(skipped(plan(root, base))).toEqual([]);
});

test("build discovery does not read a link candidate", () => {
  const { root } = fixture();
  const tree = workingTree(root);
  const link = "tools/linked.ts";
  const inputs = checkInputs(
    {
      ...tree,
      files: () => [...tree.files(), link],
      kind: (file) => (file === link ? "link" : tree.kind(file)),
      read: (file) => {
        if (file === link) throw new Error("discovery read a link");
        return tree.read(file);
      },
    },
    STAGE_MODELS,
  );
  expect(inputs.unbounded).toContain(link);
});

test("unbundled sources do not add their imports to the build model", () => {
  const { root } = fixture();
  for (const ext of ["js", "ts"])
    write(root, `tools/example.${ext}`, 'import "./missing";\n');
  git(root, "add", "tools");
  git(root, "commit", "-q", "-m", "unbundled sources");
  write(root, "docs/guide.md", "changed\n");
  expect(skipped(plan(root, "HEAD"))).toContain(BUILD);
  const inputs = checkInputs(workingTree(root), STAGE_MODELS);
  expect(inputs.unbounded).toBeUndefined();
  expect(inputs.paths.has("design/lib.ts")).toBe(true);
});

test("the build input model can be resolved from the checkout", () => {
  const inputs = checkInputs(workingTree(jig), STAGE_MODELS);
  expect(inputs.unbounded).toBeUndefined();
  expect(inputs.paths.has("tools/hub-install/owner-chores.ts")).toBe(true);
});

test("grouped input entries apply code exclusions independently", () => {
  const { root } = fixture();
  const entry = { check: "fixture-command", source: ["tools/**"], outputs: [] };
  const tree = workingTree(root);
  const excluded = { ...entry, notCode: ["tools/build.ts"] };
  expect(checkInputs(tree, [excluded]).paths.has("design/lib.ts")).toBe(false);
  const inputs = checkInputs(tree, [
    excluded,
    { ...entry, code: ["tools/build.ts"] },
  ]);
  expect(inputs.paths.has("design/lib.ts")).toBe(true);
});

test("a generated-tree marker makes every nested output a check input", () => {
  const { root } = fixture();
  const inputs = checkInputs(workingTree(root), [
    {
      check: "fixture-command",
      source: [],
      outputs: ["out[1]/.generated-tree"],
    },
  ]);
  expect(isInput(inputs, "out[1]/nested/new.txt")).toBe(true);
  expect(isInput(inputs, "out1/nested/new.txt")).toBe(false);
});

const strace = Bun.which("strace");
/** Set where the live test must run, so a missing strace fails it instead of skipping it. */
const REQUIRE_STRACE = process.env.JIG_REQUIRE_STRACE === "1";

describe("the read audit around a modelled stage", () => {
  test.skipIf(
    process.platform !== "linux" || (strace === null && !REQUIRE_STRACE),
  )(
    "a build that reads only its model passes, and one that reads outside it fails",
    async () => {
      expect(strace).not.toBeNull();
      const trace = { JIG_GATES_TRACE_INPUTS: "1" };
      const prepared = fixture(PREPARED_BUILD).root;
      expect(await buildStage(prepared, true, trace)).toBe(3);
      expect(await buildStage(prepared, true, trace, preparedContext)).toBe(0);
      const { root } = fixture();
      expect(await buildStage(root, true, trace)).toBe(0);
      write(root, "docs/secret.md", "read\n");
      write(
        root,
        "tools/build.ts",
        `import { readFileSync } from "node:fs";\nreadFileSync("docs/secret.md");\n${BUILD_SCRIPT}`,
      );
      expect(await buildStage(root, true)).toBe(0);
      const error = spyOn(console, "error");
      try {
        expect(await buildStage(root, true, trace)).toBe(1);
        expect(error.mock.calls.flat().join("\n")).toMatch(
          /stage-inputs.*docs\/secret\.md/,
        );
      } finally {
        error.mockRestore();
      }
    },
  );
});
