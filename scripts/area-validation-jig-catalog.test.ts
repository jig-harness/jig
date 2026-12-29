import { expect, test } from "bun:test";
import { readSnapshot } from "../tools/packages/boundaries.ts";
import { selectEvidence } from "../tools/packages/select.ts";
import {
  MAX_NARROW_SEPARATE_TESTS,
  narrowSuites,
  separateSuites,
} from "./area-validation.ts";
import {
  cachedReader,
  jig,
  leadsTo,
  legPathProblems,
  pkgFile,
  planOf,
  testLegs,
  testsOf,
  tracked,
} from "./area-validation-jig-fixture.ts";
import { planChange } from "./change-areas.ts";
import { effectiveSkipped } from "./gates-narrow.ts";
import { testReach } from "./test-reach.ts";

test("on Jig's catalog a documentation-only change runs no test leg", () => {
  expect(
    testLegs(
      "changes/a-note.md",
      "docs/LIFECYCLE.md",
      "design/plan.md",
      "README.md",
    ),
  ).toEqual([]);
});

test("on Jig's catalog a change to a file only its own skill uses runs that skill's tests and the tests naming its files bare, not the whole suite", () => {
  // Built in parts: a test that spelled the file's name would depend on it.
  const leaf = `packages/harness/src/skills/audit/lib/${"feedback"}.ts`;
  const legs = testLegs(leaf);
  // The skill's tests and the shared tests are one leg, sharded; every shard
  // carries the same paths.
  const paths = (legs[0]?.paths ?? "").split(" ");
  expect(new Set(legs.map((leg) => leg.paths)).size).toBe(1);
  // Another skill's test that spells a shared file name bare is kept, as the
  // name could mean the file of that name in any skill.
  expect(paths).toContain("./tools/packages/");
  expect(paths).toContain("./plugin/shared/__tests__/");
  expect(paths.length).toBeLessThan(40);
  expect(paths).not.toContain("./website/");
});

test("on Jig's catalog a change runs the tests that depend on it outside its areas", () => {
  // Built in parts: a test that spelled the file's name would depend on it.
  const changed = `tools/plugin/${"artifact"}.ts`;
  const { areas, seedAreas, matrix } = planOf(changed);
  // CI hands each shard its own leg's paths, so every shard must carry them.
  const legs = testsOf(matrix);
  expect(legs.length).toBeGreaterThan(0);
  expect(new Set(legs.map((leg) => leg.paths)).size).toBe(1);
  const paths = legs[0]?.paths?.split(" ") ?? [];
  expect(paths).toContain("./tools/plugin/");
  // A test outside the change's own directories still runs.
  expect(paths).toContain("./scripts/check-plugin.test.ts");
  // Nothing already under a listed directory is listed again.
  expect(paths.filter((p) => p.startsWith("./tools/plugin/"))).toEqual([
    "./tools/plugin/",
  ]);
  // Every listed file is one the root suite runs and, by a walk apart from
  // the one that selected it, leads to the change.
  expect(legPathProblems(changed, paths)).toEqual([]);
  // A few reached drive-pr tests run directly in the gate-set leg instead of
  // starting every shard of the drive-pr-suite job: exactly the reached
  // files, never the suite's directory.
  const drivePaths = paths.filter((p) => p.startsWith("./tools/drive-pr/"));
  const reachedDrive = testReach([changed], tracked, cachedReader)
    .tests.filter((t) => t.startsWith("tools/drive-pr/"))
    .map((t) => `./${t}`);
  expect(reachedDrive.length).toBeLessThanOrEqual(MAX_NARROW_SEPARATE_TESTS);
  expect(drivePaths).toEqual(reachedDrive);
  // The gate runner lifts the drive-pr ignore for those files only when no
  // listed directory overlaps the suite; kept, neither job would run them.
  const suites = separateSuites(jig);
  expect(suites).toContain("tools/drive-pr/**");
  expect(effectiveSkipped(suites, narrowSuites(jig), paths)).not.toContain(
    "tools/drive-pr/**",
  );
  // Known dependents, named apart from the walk, so a walker that drops one
  // cannot shrink both sides together. The walk never follows a name out of a
  // test file, so spelling them here leaves their reach as it is.
  expect(drivePaths).toEqual(
    expect.arrayContaining([
      "./tools/drive-pr/__tests__/base-drift.test.ts",
      "./tools/drive-pr/__tests__/drive-pr-drive-targeted-checks.test.ts",
      "./tools/drive-pr/__tests__/drive-pr-findings-session-tokens.test.ts",
      "./tools/drive-pr/__tests__/drive-pr-model-provenance.test.ts",
    ]),
  );
  expect(areas).not.toContain("drive-pr");
  expect(seedAreas).not.toContain("drive-pr");
}, 30_000);

test("on Jig's catalog a change directly under the drive-pr area runs that suite in its own job, even when its reached tests would fit the gate-set leg", () => {
  // Built in parts, as above. Its reached drive-pr tests fit the narrowing
  // cap, so only the area's own selection keeps them out of the leg.
  const changed = `packages/harness/src/skills/drive-pr/${"arm-drive"}.ts`;
  const reached = testReach([changed], tracked, cachedReader).tests.filter(
    (t) => t.startsWith("tools/drive-pr/"),
  );
  expect(reached.length).toBeGreaterThan(0);
  expect(reached.length).toBeLessThanOrEqual(MAX_NARROW_SEPARATE_TESTS);
  const plan = planOf(changed);
  expect(plan.seedAreas).toContain("drive-pr");
  expect(plan.areas).toContain("drive-pr");
  // No fallback to every shard either: each test leg names its paths. The
  // change also selects areas with test directories of their own, so a plan
  // with no test leg at all has dropped their tests.
  const legs = testsOf(plan.matrix);
  expect(legs.length).toBeGreaterThan(0);
  expect(legs.every((leg) => leg.paths !== undefined)).toBe(true);
  expect(
    legs
      .flatMap((leg) => leg.paths?.split(" ") ?? [])
      .some((p) => p.startsWith("./tools/drive-pr/")),
  ).toBe(false);
});

/** The site serves the app on sample data, so it is built and checked too. */
const IN_THE_SITE = new Set(["package-app", "package-protocol"]);

test.each([
  [
    pkgFile("protocol", "src/index.ts"),
    "package-protocol",
    ["./packages/protocol/", "./tools/formal/"],
  ],
  [pkgFile("hub", "src/main.ts"), "package-hub", ["./tools/formal/"]],
  [pkgFile("app", "src/display.ts"), "package-app", []],
  [
    pkgFile("dispatcher", "src/handlers/route-work-order.ts"),
    "package-dispatcher",
    [],
  ],
  [pkgFile("harness", "src/main.ts"), "package-harness", []],
  [pkgFile("integration", "src/main.ts"), "package-integration", []],
] as const)(
  "on Jig's catalog a one-file change to %s runs only the expected test directories",
  (file, areaId, extraDirs) => {
    const plan = planOf(file);
    expect(plan.areas).toContain(areaId);
    expect(plan.areas).not.toContain("drive-pr");
    expect(plan.areas.includes("website")).toBe(IN_THE_SITE.has(areaId));
    expect(plan.areas).not.toContain("tools-procedures");
    const dirs = [...extraDirs, "./tools/design/", "./tools/packages/"].sort();
    const legs = testsOf(plan.matrix);
    expect(legs.length).toBeGreaterThan(0);
    // Every shard carries the same paths.
    expect(new Set(legs.map((leg) => leg.paths)).size).toBe(1);
    const paths = legs[0]?.paths?.split(" ") ?? [];
    expect(paths.filter((path) => path.endsWith("/")).sort()).toEqual(dirs);
    // A test file listed beside the directories must be run by the root suite
    // and must lead to the change.
    expect(legPathProblems(file, paths)).toEqual([]);
  },
);

test("an explicit leg path the root suite does not run fails before the reach check", () => {
  const file = pkgFile("dispatcher", "src/handlers/route-work-order.ts");
  const replay = pkgFile("dispatcher", "replay/route-work-order.test.ts");
  // The replay imports the handler, so reach alone would accept it, but the
  // root suite ignores package replays.
  expect(leadsTo(replay, file, tracked, cachedReader)).toBe(true);
  expect(legPathProblems(file, [`./${replay}`])).toEqual([
    `${replay} is not run by the root suite`,
  ]);
  // A controlled fixture: once the suite runs the same path it passes.
  const files = ["bunfig.toml", file, replay];
  const source = (path: string) =>
    path === replay ? 'import "../src/handlers/route-work-order.ts";' : "";
  // Reading the replay would mean its reach was checked first.
  const excluded = (path: string) => {
    if (path === "bunfig.toml")
      return 'test = { pathIgnorePatterns = ["**/replay/**"] }';
    throw new Error(`read ${path}`);
  };
  expect(legPathProblems(file, [`./${replay}`], files, excluded)).toEqual([
    `${replay} is not run by the root suite`,
  ]);
  expect(legPathProblems(file, [`./${replay}`], files, source)).toEqual([]);
});

test("a runnable leg path that does not lead to the change is a problem", () => {
  const files = ["outside/target.ts", "outside/unrelated.test.ts"];
  expect(
    legPathProblems(
      "outside/target.ts",
      ["./outside/unrelated.test.ts"],
      files,
      () => "",
    ),
  ).toEqual(["outside/unrelated.test.ts does not lead to outside/target.ts"]);
});

test("a leg path the gate runner refuses is a problem even when the file it nearly spells is right", () => {
  const files = ["outside/target.ts", "outside/reach.test.ts"];
  const read = (path: string) =>
    path === "outside/reach.test.ts" ? 'import "./target.ts";' : "";
  const problems = (path: string) =>
    legPathProblems("outside/target.ts", [path], files, read);
  expect(problems("./outside/reach.test.ts")).toEqual([]);
  expect(problems("./outside/")).toEqual([]);
  for (const bad of [
    "xxoutside/reach.test.ts",
    "outside/reach.test.ts",
    "//outside/reach.test.ts",
    "outside/",
  ])
    expect(problems(bad)).toEqual([
      `${bad} is not a path the gate runner accepts`,
    ]);
});

test("run configuration that cannot be read is a problem, not an empty exclusion list", () => {
  const files = ["bunfig.toml", "outside/target.ts", "outside/reach.test.ts"];
  const problems = (config: () => string) =>
    legPathProblems(
      "outside/target.ts",
      ["./outside/reach.test.ts"],
      files,
      (path) => {
        if (path === "bunfig.toml") return config();
        return path === "outside/reach.test.ts" ? 'import "./target.ts";' : "";
      },
    );
  const unknown = [
    "what the root suite runs is unknown: bunfig.toml is unreadable",
  ];
  expect(problems(() => "not = [toml")).toEqual(unknown);
  expect(
    problems(() => {
      throw new Error("cannot read");
    }),
  ).toEqual(unknown);
  expect(problems(() => "[test]\n")).toEqual([]);
});

test("a package change reaches indirect imports and split paths outside its package", () => {
  const file = pkgFile("hub", "src/main.ts");
  const helper = "outside/helper.ts";
  const indirect = "outside/indirect.test.ts";
  const split = "outside/split.test.ts";
  const unrelated = "outside/unrelated.test.ts";
  const files: Record<string, string> = {
    [file]: "",
    [helper]: `import "../${file}";`,
    [indirect]: 'import "./helper.ts";',
    [split]: `const command = ["main.ts"], options = { cwd: "${pkgFile("hub", "src")}" };`,
    [unrelated]: `const script = "${pkgFile("hub", "src/main-helper.ts")}";`,
    [pkgFile("hub", "src/main-helper.ts")]: "",
  };
  const read = (path: string) => files[path] ?? "";
  const plan = planChange([file], jig, Object.keys(files), read);
  const legs = testsOf(plan.matrix);
  expect(legs).toHaveLength(1);
  expect(
    legs[0]?.paths
      ?.split(" ")
      .filter((path) => !path.endsWith("/"))
      .sort(),
  ).toEqual([`./${indirect}`, `./${split}`]);
  // The check on the real legs tells the same tests apart.
  expect(
    [indirect, split, unrelated].filter((path) =>
      leadsTo(path, file, Object.keys(files), read),
    ),
  ).toEqual([indirect, split]);
});

test("the leadsTo verifier and the walk resolve the supported relative import forms", () => {
  const testFile = "outside/import-form.test.ts";
  const cases: {
    name: string;
    target: string;
    specifier: string;
  }[] = [
    {
      name: "an extensionless import",
      target: "outside/target.ts",
      specifier: "./target",
    },
    {
      name: "a directory index",
      target: "outside/dir/index.ts",
      specifier: "./dir",
    },
    {
      name: "a TypeScript source by its compiled .js name",
      target: "outside/target.ts",
      specifier: "./target.js",
    },
    {
      name: "a query suffix",
      target: "outside/target.ts",
      specifier: "./target.ts?raw",
    },
    {
      name: "a fragment suffix",
      target: "outside/target.ts",
      specifier: "./target.ts#fragment",
    },
    {
      name: "a suffix with a line break",
      target: "outside/target.ts",
      specifier: "./target.ts?one\\ntwo",
    },
  ];
  for (const { name, target, specifier } of cases) {
    const files: Record<string, string> = {
      [testFile]: 'import "./helper.ts";',
      "outside/helper.ts": `import "${specifier}";`,
      [target]: "",
    };
    const read = (path: string) => files[path] ?? "";
    expect(leadsTo(testFile, target, Object.keys(files), read), name).toBe(
      true,
    );
    expect(testReach([target], Object.keys(files), read).tests, name).toEqual([
      testFile,
    ]);
  }
});

test("a relative import leads to the first file it can mean, and to none when no file matches", () => {
  const testFile = "outside/import-form.test.ts";
  const reachOf = (specifier: string, targets: string[]) => {
    const files: Record<string, string> = {
      [testFile]: 'import "./helper.ts";',
      "outside/helper.ts": `import "${specifier}";`,
      ...Object.fromEntries(targets.map((target) => [target, ""])),
    };
    const read = (path: string) => files[path] ?? "";
    const known = Object.keys(files);
    const reached = targets.filter((target) =>
      leadsTo(testFile, target, known, read),
    );
    // The walk picks the same winner.
    expect(
      targets.filter((target) =>
        testReach([target], known, read).tests.includes(testFile),
      ),
      specifier,
    ).toEqual(reached);
    return reached;
  };
  // The loser comes first, so the order of the files does not decide.
  expect(
    reachOf("./target", ["outside/target.tsx", "outside/target.ts"]),
  ).toEqual(["outside/target.ts"]);
  expect(
    reachOf("./target", ["outside/target/index.ts", "outside/target.json"]),
  ).toEqual(["outside/target.json"]);
  expect(
    reachOf("./target.js", ["outside/target.ts", "outside/target.js"]),
  ).toEqual(["outside/target.js"]);
  expect(
    reachOf("./missing", ["outside/target.ts", "outside/missing.css"]),
  ).toEqual([]);
});

/** Declarations beside `outside/target.ts` that load nothing. */
const TYPE_ONLY_FORMS = [
  `import { type T } from "./target.ts";`,
  `import { type T as U } from "./target.ts";`,
  `export { type T } from "./target.ts";`,
  `export { type T, type U as V } from "./target.ts";`,
  `import type { T } from "./target.ts";`,
  `import type T from "./target.ts";`,
  `import type * as all from "./target.ts";`,
  `export type { T } from "./target.ts";`,
  `export type * from "./target.ts";`,
  `import{type T}from"./target.ts"`,
  `import { type /* why; "so" */ T } from "./target.ts";`,
  `import { // the user's\n  type T,\n} from "./target.ts";`,
  `import /* why */ type { T } from "./target.ts";`,
  `export { type Röle } from "./target.ts";`,
  `// import type names\nimport type { T } from "./target.ts";`,
  `import type T = require("./target.ts");`,
  `export import type T = require("./target.ts");`,
  `export type T = import("./target.ts").T;`,
];

/**
 * Declarations that load a module and name `outside/target.ts`. All but the
 * first are found by the path they spell alone: the specifier is not relative,
 * or the declaration is code in a string.
 */
const VALUE_FORMS = [
  `import { type T, value } from "./target.ts";`,
  `import { type T, value } from "outside/target.ts";`,
  `export { type T, value } from "outside/target.ts";`,
  `import type from "outside/target.ts";`,
  `import type, { type T } from "outside/target.ts";`,
  `import { type } from "outside/target.ts";`,
  `import { type as kind } from "outside/target.ts";`,
  'const code = `import type from "./target.ts"`;',
  'const fixture = `import{type T}from"./target.ts"`;',
  'const fixture = `\nimport type { T } from "./target.ts";\n`;',
  `export type T = 1\nrun("outside/target.ts")`,
];

test("the leadsTo verifier and the walk ignore type-only declarations and keep every value one", () => {
  const file = "outside/target.ts";
  const testFile = "outside/type-only.test.ts";
  const reached = (statement: string) => {
    const files: Record<string, string> = { [file]: "", [testFile]: statement };
    const read = (path: string) => files[path] ?? "";
    const known = Object.keys(files);
    return {
      verifier: leadsTo(testFile, file, known, read),
      walk: testReach([file], known, read).tests.includes(testFile),
    };
  };
  for (const statement of TYPE_ONLY_FORMS)
    expect(reached(statement), statement).toEqual({
      verifier: false,
      walk: false,
    });
  for (const statement of VALUE_FORMS)
    expect(reached(statement), statement).toEqual({
      verifier: true,
      walk: true,
    });
});

test("on Jig's catalog a protocol change selects the areas of its workspace dependents", () => {
  const file = pkgFile("protocol", "src/index.ts");
  const plan = planOf(file);
  // Start the package selector with only manifest edges so catalog edges
  // cannot influence the set we compare against the catalog's plan.
  const snapshot = {
    ...readSnapshot({ files: () => tracked, read: cachedReader }),
    areas: {},
  };
  const selection = selectEvidence({
    base: snapshot,
    candidate: snapshot,
    changes: [{ path: file }],
  });
  expect(selection.all).toBe(false);
  for (const pkg of snapshot.packages.filter(({ name }) =>
    selection.packages.includes(name),
  )) {
    const ids = Object.entries(jig.areas)
      .filter(([, area]) => area.workspace.includes(pkg.dir))
      .map(([id]) => id);
    expect(ids.length, pkg.dir).toBeGreaterThan(0);
    for (const id of ids) expect(plan.areas, pkg.dir).toContain(id);
  }
});
