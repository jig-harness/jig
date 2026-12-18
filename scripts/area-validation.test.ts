import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { repoFiles } from "../lib/files.ts";
import type { Catalog as SharedCatalog } from "../plugin/skills/change-areas/scripts/lib/catalog.ts";
import {
  ciAreas,
  ciMatrix,
  ciTestDirs,
  countTestFiles,
  emptyOwnTestDirs,
  FILES_PER_SHARD,
  fullMatrix,
  jigValidation,
  MAX_NARROW_SEPARATE_TESTS,
  MAX_REACHED_TESTS_LENGTH,
  MAX_SHARDS,
  MAX_TEST_COMMAND_LENGTH,
  MAX_TEST_PATHS_LENGTH,
  narrowSuites,
  ownTestsProblems,
  runsWholeSuite,
  separateSuites,
  TEST_PATH,
  untestedFiles,
  withoutSuites,
} from "./area-validation.ts";
import { POSIX_ONLY_SUITES } from "./gates.ts";
import { REPO_COMMAND_MAX_OUTPUT_BYTES } from "../plugin/shared/repo-commands.ts";
import {
  CATALOG,
  catalogProblems,
  type Document,
  planChange,
  readCatalog,
  validDocument,
} from "./change-areas.ts";
import {
  fileReader,
  NO_REACH,
  type TestReach,
  testReach,
} from "./test-reach.ts";

const root = resolve(import.meta.dir, "..");

function area(
  paths: string[],
  validation?: Record<string, unknown>,
  impliedBy: string[] = [],
) {
  return {
    title: "An area",
    category: "skill",
    paths,
    workspace: [],
    impliedBy,
    deployTier: "none",
    ...(validation ? { validation } : {}),
  };
}

const fixture: SharedCatalog = {
  profiles: {
    docs: { localChecks: ["quick"], verificationChecks: ["quick"] },
    area: { localChecks: ["quick"], verificationChecks: ["quick", "slow"] },
    deep: { localChecks: ["all"], verificationChecks: ["all"] },
  },
  areas: {
    lib: area(["lib/**"], { profile: "area", ownTests: "bun run test ./lib/" }),
    app: area(
      ["app/**"],
      { profile: "area", ownTests: "bun run test ./app/ ./app/sub/" },
      ["lib"],
    ),
    long: area(
      ["long/**"],
      {
        profile: "area",
        ownTests: "bun run test ./long/",
        separateSuite: true,
      },
      ["lib"],
    ),
    broad: area(["app/**", "lib/**", "misc/**"], { profile: "area" }),
    docs: area(["*.md"], { profile: "docs" }),
    bare: area(["bare/**"]),
  },
};

function plan(
  files: string[],
  catalog = fixture,
  reach: TestReach | (() => TestReach) = NO_REACH,
) {
  return jigValidation(
    {
      changedFiles: files,
      catalog,
      seed: new Set(
        Object.keys(catalog.areas).filter((id) =>
          files.some((f) =>
            catalog.areas[id]?.paths.some((g) => new Bun.Glob(g).match(f)),
          ),
        ),
      ),
      resolved: new Set(),
    },
    reach,
  );
}

test("own tests take one shape CI can route, and a separate suite names its tests", () => {
  expect(ownTestsProblems(fixture)).toEqual([]);
  for (const ownTests of [
    "bun test ./lib/",
    "bun run test lib/",
    "bun run test ./lib",
    "bun run test ./lib/ && rm -rf /",
    "bun run test ./../lib/",
  ])
    expect(
      ownTestsProblems({ areas: { lib: area(["lib/**"], { ownTests }) } }),
    ).toHaveLength(1);
  expect(
    ownTestsProblems({
      areas: { lib: area(["lib/**"], { separateSuite: true }) },
    })[0],
  ).toContain("names no suite");
  expect(
    ownTestsProblems({
      areas: {
        lib: area(["lib/**"], {
          ownTests: "bun run test ./lib/",
          narrowReach: true,
        }),
      },
    })[0],
  ).toContain("applies only to a separateSuite");
  // Own tests overlapping another area's separate suite, inside it or around
  // it, would run in no leg.
  const nested = structuredClone(fixture);
  (nested.areas.app?.validation as Record<string, unknown>).ownTests =
    "bun run test ./app/ ./long/unit/";
  expect(ownTestsProblems(nested)).toEqual([
    "app: validation.ownTests directory ./long/unit/ overlaps long's separate suite ./long/, which every gate-set leg skips",
  ]);
  const enclosing = structuredClone(fixture);
  (enclosing.areas.app?.validation as Record<string, unknown>).ownTests =
    "bun run test ./app/";
  (enclosing.areas.long?.validation as Record<string, unknown>).ownTests =
    "bun run test ./app/sub/";
  expect(ownTestsProblems(enclosing)).toEqual([
    "app: validation.ownTests directory ./app/ overlaps long's separate suite ./app/sub/, which every gate-set leg skips",
  ]);
  // The overlap is safe when the suite's area is implied by the enclosing
  // area: owing that area then owes the suite and its job runs.
  const implied = structuredClone(enclosing);
  const long = implied.areas.long;
  if (!long) throw new Error("fixture has no long area");
  long.impliedBy.push("app");
  expect(ownTestsProblems(implied)).toEqual([]);
  // A sibling directory sharing only a name prefix does not overlap.
  const sibling = structuredClone(fixture);
  (sibling.areas.app?.validation as Record<string, unknown>).ownTests =
    "bun run test ./app/ ./longer/";
  expect(ownTestsProblems(sibling)).toEqual([]);
  // Two separate suites cannot share or nest a test directory either: the
  // suite directories are deduplicated, so the one job left checks only one
  // area and the other area's tests run nowhere when it alone is resolved.
  const sharedSuites = structuredClone(fixture);
  (sharedSuites.areas.app?.validation as Record<string, unknown>).ownTests =
    "bun run test ./app/";
  (
    sharedSuites.areas.app?.validation as Record<string, unknown>
  ).separateSuite = true;
  (sharedSuites.areas.long?.validation as Record<string, unknown>).ownTests =
    "bun run test ./app/";
  expect(ownTestsProblems(sharedSuites)).toEqual([
    "app: validation.ownTests directory ./app/ overlaps long's separate suite ./app/, which every gate-set leg skips",
    "long: validation.ownTests directory ./app/ overlaps app's separate suite ./app/, which every gate-set leg skips",
  ]);
  // The suite's area in `impliedBy` still allows the overlap in that
  // direction only.
  const sharedImplied = structuredClone(sharedSuites);
  const sharedLong = sharedImplied.areas.long;
  if (!sharedLong) throw new Error("fixture has no long area");
  sharedLong.impliedBy.push("app");
  expect(ownTestsProblems(sharedImplied)).toEqual([
    "long: validation.ownTests directory ./app/ overlaps app's separate suite ./app/, which every gate-set leg skips",
  ]);
});

test("the separate suites are the own tests of the areas the catalog marks, and follow an edit to it", () => {
  expect(separateSuites(fixture)).toEqual(["long/**"]);
  const edited = structuredClone(fixture);
  (edited.areas.app?.validation as Record<string, unknown>).separateSuite =
    true;
  expect(separateSuites(edited)).toEqual(["app/**", "app/sub/**", "long/**"]);
  // Jig's own: the drive-pr, procedures, dashboard-browser and website suites.
  expect(separateSuites(validDocument(root))).toEqual([
    "plugin/skills/drive-pr/**",
    "tools/procedures/**",
    "dashboard/browser/**",
    "website/**",
  ]);
  // Only a narrowReach suite's ignore can be lifted for listed test files.
  expect(narrowSuites(fixture)).toEqual([]);
  const narrow = structuredClone(fixture);
  (narrow.areas.long?.validation as Record<string, unknown>).narrowReach = true;
  expect(narrowSuites(narrow)).toEqual(["long/**"]);
  expect(narrowSuites(validDocument(root))).toEqual([
    "plugin/skills/drive-pr/**",
  ]);
});

test("a file only an area without own tests holds is untested, and deepens the plan", () => {
  expect(
    untestedFiles(["misc/x.ts", "app/x.ts", "README.md"], fixture),
  ).toEqual(["misc/x.ts"]);
  expect(plan(["app/x.ts"])).toMatchObject({
    profiles: ["area"],
    localChecks: ["quick", "bun run test ./app/ ./app/sub/"],
  });
  expect(plan(["README.md"])).toMatchObject({
    profiles: ["docs"],
    localChecks: ["quick"],
  });
  // An area with no validation block runs at the deepest profile.
  for (const files of [["misc/x.ts"], ["app/x.ts", "stray.txt"], ["bare/x.ts"]])
    expect(plan(files)).toMatchObject({
      profiles: expect.arrayContaining(["deep"]),
      localChecks: ["all"],
      verificationChecks: ["all"],
    });
});

test("a local plan runs the reached tests no seed area's own tests hold, and deepens when it cannot pass them", () => {
  const reach: TestReach = {
    tests: ["app/x.test.ts", "misc/uses-lib.test.ts", "long/y.test.ts"],
    everyRun: [],
  };
  const run =
    "bun run test ./app/x.test.ts ./misc/uses-lib.test.ts ./long/y.test.ts";
  expect(plan(["lib/x.ts"], fixture, reach)).toMatchObject({
    profiles: ["area"],
    localChecks: ["quick", "bun run test ./lib/", run],
    verificationChecks: ["quick", "slow", "bun run test ./lib/", run],
  });
  // A reached test the seed area's own tests already hold adds nothing.
  expect(
    plan(["lib/x.ts"], fixture, { tests: ["lib/x.test.ts"], everyRun: [] }),
  ).toMatchObject({ localChecks: ["quick", "bun run test ./lib/"] });
  const deep = { localChecks: ["all"], verificationChecks: ["all"] };
  // A list too long for one run is split into several, each a command
  // cmd.exe can hold, together naming every reached test.
  const many = Array.from({ length: 600 }, (_, i) => `misc/t${i}.test.ts`);
  const split = plan(["lib/x.ts"], fixture, { tests: many, everyRun: [] });
  const runs = split.localChecks.filter((check) =>
    check.startsWith("bun run test ./misc/"),
  );
  expect(runs.length).toBeGreaterThan(1);
  for (const run of runs)
    expect(run.length).toBeLessThanOrEqual(MAX_TEST_COMMAND_LENGTH);
  expect(MAX_TEST_COMMAND_LENGTH).toBeLessThan(8191);
  expect(runs.flatMap((run) => run.split(" ").slice(3))).toEqual(
    many.map((file) => `./${file}`),
  );
  expect(split.verificationChecks).toEqual(expect.arrayContaining(runs));
  expect(split.localChecks).not.toContain("all");
  // A reach whose runs together outgrow the bound runs it all, so the
  // printed plan stays within a repository command's output.
  const most = Array.from({ length: 2_000 }, (_, i) => `misc/t${i}.test.ts`);
  const fits = (n: number) =>
    plan(["lib/x.ts"], fixture, { tests: most.slice(0, n), everyRun: [] });
  let longest = 0;
  while (
    longest < most.length &&
    !fits(longest + 1).localChecks.includes("all")
  )
    longest += 1;
  expect(longest).toBeGreaterThan(runs.length);
  const widest = fits(longest);
  const listed = widest.localChecks
    .filter((check) => check.startsWith("bun run test ./misc/"))
    .reduce((sum, run) => sum + run.length, 0);
  expect(listed).toBeLessThanOrEqual(MAX_REACHED_TESTS_LENGTH);
  expect(listed).toBeGreaterThan(MAX_REACHED_TESTS_LENGTH - 64);
  expect(Buffer.byteLength(JSON.stringify(widest))).toBeLessThan(
    REPO_COMMAND_MAX_OUTPUT_BYTES,
  );
  expect(fits(most.length)).toMatchObject(deep);
  // A path that cannot be passed safely, or a changed file every run loads,
  // runs it all.
  expect(
    plan(["lib/x.ts"], fixture, { tests: ["odd dir/a.test.ts"], everyRun: [] }),
  ).toMatchObject(deep);
  expect(
    plan(["lib/x.ts"], fixture, { tests: [], everyRun: ["lib/x.ts"] }),
  ).toMatchObject(deep);
});

test("a plan the catalog already sends to the whole gate set never walks the reach", () => {
  let walks = 0;
  const walk = (): TestReach => {
    walks += 1;
    return { tests: ["misc/uses-lib.test.ts"], everyRun: [] };
  };
  // misc has no own tests, so the catalog alone selects the deepest profile.
  expect(plan(["misc/x.ts"], fixture, walk)).toMatchObject({
    localChecks: ["all"],
  });
  expect(walks).toBe(0);
  expect(plan(["lib/x.ts"], fixture, walk)).toMatchObject({
    localChecks: [
      "quick",
      "bun run test ./lib/",
      "bun run test ./misc/uses-lib.test.ts",
    ],
  });
  expect(walks).toBe(1);
});

test("a local plan leaves out the reached tests in the suites its platform's gates skip", () => {
  const reach: TestReach = {
    tests: [
      "tools/launcher/a.test.ts",
      "scripts/gates-mirror.test.ts",
      "misc/b.test.ts",
    ],
    everyRun: ["bunfig.toml"],
  };
  expect(withoutSuites(reach, POSIX_ONLY_SUITES)).toEqual({
    tests: ["misc/b.test.ts"],
    everyRun: ["bunfig.toml"],
  });
  expect(withoutSuites(reach, [])).toEqual(reach);
});

test("CI tests what the changed files' tested areas reach, never the separate suites, and outermost directories once", () => {
  // lib is implied by app and long; long runs in a job of its own.
  expect(ciTestDirs(["lib/x.ts"], fixture)).toEqual(["app/", "lib/"]);
  // The broad area holds app/x.ts too, but has no own tests to reach with.
  expect(ciTestDirs(["app/x.ts"], fixture)).toEqual(["app/"]);
  expect(ciTestDirs(["long/x.ts"], fixture)).toEqual([]);
  expect(ciTestDirs(["README.md"], fixture)).toEqual([]);
});

test("CI follows an edge out of an area without own tests only for a file no tested area holds", () => {
  const edged: SharedCatalog = {
    ...fixture,
    areas: {
      ...fixture.areas,
      guide: area(
        ["guide/**"],
        { profile: "area", ownTests: "bun run test ./guide/" },
        ["docs", "broad"],
      ),
    },
  };
  // README.md belongs only to docs, which has no own tests: its edge counts.
  expect(ciTestDirs(["README.md"], edged)).toEqual(["guide/"]);
  // app/x.ts is in app, which has own tests, so its broad area seeds nothing.
  expect(ciTestDirs(["app/x.ts"], edged)).toEqual(["app/"]);
  // misc/x.ts belongs only to broad, which has no own tests.
  expect(ciTestDirs(["misc/x.ts"], edged)).toEqual(["guide/"]);
});

test("CI's matrix: every shard for the deepest plan, legs for the reached tests by their count, the checks leg alone otherwise", () => {
  const count = (n: number) => () => n;
  const matrix = (files: string[], n: number) =>
    ciMatrix(plan(files), files, fixture, count(n), NO_REACH);
  expect(matrix(["misc/x.ts"], 5)).toEqual(fullMatrix());
  expect(matrix(["README.md"], 5)).toEqual({ include: [{ part: "checks" }] });
  // A reached directory with no test file runs no leg.
  expect(matrix(["app/x.ts"], 0)).toEqual({ include: [{ part: "checks" }] });
  expect(matrix(["app/x.ts"], 3)).toEqual({
    include: [
      { part: "checks" },
      { part: "tests", shard: "1/1", paths: "./app/" },
    ],
  });
  const legs = (n: number) =>
    matrix(["lib/x.ts"], n).include.filter((leg) => leg.part === "tests");
  expect(legs(FILES_PER_SHARD + 1).map((leg) => leg.shard)).toEqual([
    "1/2",
    "2/2",
  ]);
  expect(legs(FILES_PER_SHARD * 100)).toHaveLength(MAX_SHARDS);
  expect(legs(1)[0]?.paths).toBe("./app/ ./lib/");
});

test("CI counts every Bun test-file form when sizing shards", () => {
  expect(
    countTestFiles(
      [
        "scripts/a.test.js",
        "scripts/b.spec.ts",
        "scripts/c_test.mjs",
        "scripts/d_spec.mts",
        "scripts/e.test.cjs",
        "scripts/f.spec.cts",
        "scripts/g_test.jsx",
        "scripts/h_spec.tsx",
      ],
      ["scripts/"],
    ),
  ).toBe(8);
  expect(
    countTestFiles(
      ["scripts/sample.spec.mtsx", "scripts/example.test.cjsx"],
      ["scripts/"],
    ),
  ).toBe(0);
  // A skipped separate suite's files under a listed directory never run there.
  expect(
    countTestFiles(
      ["tools/a.test.ts", "tools/procedures/b.test.ts"],
      ["tools/"],
      ["tools/procedures/"],
    ),
  ).toBe(1);
});

const reachOf = (...tests: string[]): TestReach => ({ tests, everyRun: [] });
const testsOf = (matrix: ReturnType<typeof fullMatrix>) =>
  matrix.include.filter((leg) => leg.part === "tests");

test("the test legs add the dependent test files the reached directories do not hold, and count them", () => {
  const files = ["app/x.ts"];
  const reach = reachOf("app/in.test.ts", "other/a.test.ts", "z/b.test.tsx");
  expect(ciMatrix(plan(files), files, fixture, () => 3, reach)).toEqual({
    include: [
      { part: "checks" },
      {
        part: "tests",
        shard: "1/1",
        paths: "./app/ ./other/a.test.ts ./z/b.test.tsx",
      },
    ],
  });
  // The legs split the directories' tests and the added files together.
  const legs = testsOf(
    ciMatrix(plan(files), files, fixture, () => FILES_PER_SHARD - 1, reach),
  );
  expect(legs.map((leg) => leg.shard)).toEqual(["1/2", "2/2"]);
  // A change whose areas declare no test leg still runs what depends on it.
  expect(
    testsOf(
      ciMatrix(
        plan(["README.md"]),
        ["README.md"],
        fixture,
        () => 0,
        reachOf("other/a.test.ts"),
      ),
    ),
  ).toEqual([{ part: "tests", shard: "1/1", paths: "./other/a.test.ts" }]);
});

test("a dependent test in a separate suite selects that suite's job instead of a leg", () => {
  const files = ["app/x.ts"];
  const reach = reachOf("long/a.test.ts");
  expect(ciMatrix(plan(files), files, fixture, () => 3, reach)).toEqual({
    include: [
      { part: "checks" },
      { part: "tests", shard: "1/1", paths: "./app/" },
    ],
  });
  const areas = (r: TestReach) =>
    ciAreas(
      ["app"],
      plan(files),
      fixture,
      r,
      ciMatrix(plan(files), files, fixture, () => 3, r),
    );
  expect(areas(reach)).toEqual(["app", "long"]);
  expect(areas(NO_REACH)).toEqual(["app"]);
  // The legs are sized without the separate suites they skip.
  const seen: string[][] = [];
  ciMatrix(
    plan(files),
    files,
    fixture,
    (_dirs, skipped) => {
      seen.push(skipped);
      return 3;
    },
    reach,
  );
  expect(seen).toEqual([["long/"]]);
});

test("a narrowReach separate suite runs a few reached tests in the gate-set leg, and runs its own job when resolved or over the threshold", () => {
  const narrow = structuredClone(fixture);
  (narrow.areas.long?.validation as Record<string, unknown>).narrowReach = true;
  const files = ["app/x.ts"];
  const few = reachOf("long/a.test.ts", "long/b.test.ts");
  const fewMatrix = ciMatrix(plan(files, narrow), files, narrow, () => 3, few);
  expect(fewMatrix).toEqual({
    include: [
      { part: "checks" },
      {
        part: "tests",
        shard: "1/1",
        paths: "./app/ ./long/a.test.ts ./long/b.test.ts",
      },
    ],
  });
  expect(ciAreas(["app"], plan(files, narrow), narrow, few, fewMatrix)).toEqual(
    ["app"],
  );
  // Exactly at the threshold, every reached test still runs in the leg.
  const atLimit = reachOf(
    ...Array.from(
      { length: MAX_NARROW_SEPARATE_TESTS },
      (_, i) => `long/t${i}.test.ts`,
    ),
  );
  const atLimitMatrix = ciMatrix(
    plan(files, narrow),
    files,
    narrow,
    () => 3,
    atLimit,
  );
  expect(testsOf(atLimitMatrix)[0]?.paths?.split(" ")).toEqual([
    "./app/",
    ...atLimit.tests.map((t) => `./${t}`),
  ]);
  expect(
    ciAreas(["app"], plan(files, narrow), narrow, atLimit, atLimitMatrix),
  ).toEqual(["app"]);
  // A change the suite's area is implied by (lib, through impliedBy) resolves
  // to the suite, so its own job runs even for a few reached tests.
  const implied = ["lib/x.ts"];
  const impliedMatrix = ciMatrix(
    plan(implied, narrow),
    implied,
    narrow,
    () => 3,
    few,
  );
  expect(impliedMatrix).toEqual({
    include: [
      { part: "checks" },
      { part: "tests", shard: "1/1", paths: "./app/ ./lib/" },
    ],
  });
  expect(
    ciAreas(["lib", "app"], plan(implied, narrow), narrow, few, impliedMatrix),
  ).toEqual(["lib", "app", "long"]);
  // Over the threshold, the separate suite's own job runs instead.
  const many = reachOf(
    ...Array.from(
      { length: MAX_NARROW_SEPARATE_TESTS + 1 },
      (_, i) => `long/t${i}.test.ts`,
    ),
  );
  const manyMatrix = ciMatrix(
    plan(files, narrow),
    files,
    narrow,
    () => 3,
    many,
  );
  expect(manyMatrix).toEqual({
    include: [
      { part: "checks" },
      { part: "tests", shard: "1/1", paths: "./app/" },
    ],
  });
  expect(
    ciAreas(["app"], plan(files, narrow), narrow, many, manyMatrix),
  ).toEqual(["app", "long"]);
  // A change inside the suite itself (or implied into it) still runs its own job.
  const ownMatrix = ciMatrix(
    plan(["long/x.ts"], narrow),
    ["long/x.ts"],
    narrow,
    () => 0,
    few,
  );
  expect(ownMatrix).toEqual({ include: [{ part: "checks" }] });
  expect(
    ciAreas(["long"], plan(["long/x.ts"], narrow), narrow, few, ownMatrix),
  ).toEqual(["long"]); // A leg directory overlapping the suite keeps its ignore in the gate set,
  // so the suite is not narrowed and its own job runs the reached test.
  const overlapping = structuredClone(narrow);
  (overlapping.areas.app?.validation as Record<string, unknown>).ownTests =
    "bun run test ./app/ ./long/unit/";
  const inner = reachOf("long/integration/a.test.ts");
  const innerMatrix = ciMatrix(
    plan(files, overlapping),
    files,
    overlapping,
    () => 3,
    inner,
  );
  expect(testsOf(innerMatrix)[0]?.paths).toBe("./app/ ./long/unit/");
  expect(
    ciAreas(["app"], plan(files, overlapping), overlapping, inner, innerMatrix),
  ).toEqual(["app", "long"]);
});

test("the deepest plan, or a change every test run loads, runs the whole suite and every separate suite", () => {
  const everyRun: TestReach = { tests: [], everyRun: ["app/x.ts"] };
  expect(
    ciMatrix(plan(["app/x.ts"]), ["app/x.ts"], fixture, () => 3, everyRun),
  ).toEqual(fullMatrix());
  expect(
    ciAreas(["app"], plan(["app/x.ts"]), fixture, everyRun, fullMatrix()),
  ).toEqual(["app", "long"]);
  expect(
    ciAreas([], plan(["stray.txt"]), fixture, NO_REACH, fullMatrix()),
  ).toEqual(["long"]);
});

test("a list of test paths a leg cannot carry, or could not pass on, runs the whole suite", () => {
  const files = ["app/x.ts"];
  const matrix = (reach: TestReach) =>
    ciMatrix(plan(files), files, fixture, () => 3, reach);
  const name = "d".repeat(100);
  const many = Array.from(
    { length: Math.ceil(MAX_TEST_PATHS_LENGTH / 100) },
    (_, i) => `${name}/${i}.test.ts`,
  );
  expect(matrix(reachOf(...many))).toEqual(fullMatrix());
  expect(matrix(reachOf("odd dir/a.test.ts"))).toEqual(fullMatrix());
  // The fallback owes the separate suites too, as the whole suite does.
  const fallback = reachOf("odd dir/a.test.ts");
  expect(
    ciAreas(["app"], plan(files), fixture, fallback, matrix(fallback)),
  ).toEqual(["app", "long"]);
});

test("a test path is a directory or a test file inside the repository", () => {
  for (const good of [
    "./scripts/",
    "./plugin/send/__tests__/a.test.ts",
    "./dashboard/src/b.test.tsx",
    "./root.test.ts",
  ])
    expect(TEST_PATH.test(good)).toBe(true);
  for (const bad of [
    "scripts/",
    "./scripts",
    "./a/b.ts",
    "./../a.test.ts",
    "./a/../b.test.ts",
    "./a/./b.test.ts",
    "./.test.ts",
    "../a.test.ts",
    "a.test.ts",
    "./a;b.test.ts",
    "./a b.test.ts",
    "./$(x).test.ts",
  ])
    expect(TEST_PATH.test(bad)).toBe(false);
});

test("an own-test directory with no test file is reported, one beside a live directory included", () => {
  const catalog: SharedCatalog = {
    areas: {
      live: area(["a/**"], { ownTests: "bun run test ./a/" }),
      stale: area(["b/**"], { ownTests: "bun run test ./b/ ./gone/" }),
      typo: area(["c/**"], { ownTests: "bun run test ./cc/" }),
      bare: area(["d/**"]),
    },
  };
  expect(
    emptyOwnTestDirs(catalog, ["a/x.test.ts", "b/y.test.ts", "c/z.test.ts"]),
  ).toEqual([
    "stale: validation.ownTests names ./gone/, which holds no test file",
    "typo: validation.ownTests names ./cc/, which holds no test file",
  ]);
});

// The acceptance cases, on Jig's own catalog and files.
const jig = validDocument(root);
const tracked = repoFiles(root);
const rawReader = fileReader(root);
const textCache = new Map<string, string>();
const cachedReader = (file: string): string => {
  const hit = textCache.get(file);
  if (hit !== undefined) return hit;
  const text = rawReader(file);
  textCache.set(file, text);
  return text;
};
const planOf = (...files: string[]) =>
  planChange(files, jig, tracked, cachedReader);
const testLegs = (...files: string[]) => testsOf(planOf(...files).matrix);
const wholeSuite = testsOf(fullMatrix());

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
  const leaf = `plugin/skills/audit/scripts/lib/${"feedback"}.ts`;
  const legs = testLegs(leaf);
  // The skill's tests and the shared tests are one leg, sharded; every shard
  // carries the same paths.
  const paths = (legs[0]?.paths ?? "").split(" ");
  expect(new Set(legs.map((leg) => leg.paths)).size).toBe(1);
  // Another skill's test that spells a shared file name bare is kept, as the
  // name could mean the file of that name in any skill.
  expect(paths).toContain("./plugin/skills/audit/");
  expect(paths).toContain("./plugin/shared/__tests__/");
  expect(paths.length).toBeLessThan(40);
  expect(paths).not.toContain("./website/");
});

test("on Jig's catalog a change runs the tests that depend on it outside its areas", () => {
  const { areas, seedAreas, matrix } = planOf(
    "plugin/dispatch/lib/station-answers.ts",
  );
  const [leg] = testsOf(matrix);
  const paths = leg?.paths?.split(" ") ?? [];
  expect(paths).toContain("./plugin/dispatch/");
  expect(paths).toContain(
    "./plugin/send/__tests__/send-tracker-answer.test.ts",
  );
  // Nothing already under a listed directory is listed again.
  expect(paths.filter((p) => p.startsWith("./plugin/dispatch/"))).toEqual([
    "./plugin/dispatch/",
  ]);
  // A few reached drive-pr tests run directly in the gate-set leg instead of
  // starting every shard of the drive-pr-suite job: exactly the reached
  // files, never the suite's directory.
  const drivePaths = paths.filter((p) =>
    p.startsWith("./plugin/skills/drive-pr/"),
  );
  const reachedDrive = testReach(
    ["plugin/dispatch/lib/station-answers.ts"],
    tracked,
    cachedReader,
  )
    .tests.filter((t) => t.startsWith("plugin/skills/drive-pr/"))
    .map((t) => `./${t}`);
  expect(reachedDrive.length).toBeGreaterThan(0);
  expect(reachedDrive.length).toBeLessThanOrEqual(MAX_NARROW_SEPARATE_TESTS);
  expect(drivePaths).toEqual(reachedDrive);
  // Known dependents, named apart from the walk, so a walker that drops one
  // cannot shrink both sides together. Built in parts, as above.
  const driveTest = (name: string) =>
    `./plugin/skills/drive-pr/__tests__/${name}.${"test"}.ts`;
  expect(drivePaths).toEqual(
    expect.arrayContaining(
      ["decision-digest", "drive-state-database", "ledger-driver"].map(
        driveTest,
      ),
    ),
  );
  expect(areas).not.toContain("drive-pr");
  expect(seedAreas).not.toContain("drive-pr");
  // A change directly under plugin/skills/drive-pr/ still runs all drive-pr shards.
  const directDrive = planOf(`plugin/skills/drive-pr/scripts/${"drive"}.ts`);
  expect(directDrive.areas).toContain("drive-pr");
  expect(
    testsOf(directDrive.matrix)
      .flatMap((l) => l.paths?.split(" ") ?? [])
      .some((p) => p.startsWith("./plugin/skills/drive-pr/")),
  ).toBe(false);
});

// Built in parts so this test file does not add itself to each file's reach.
const pkgFile = (name: string, rel: string) => `${"packages"}/${name}/${rel}`;

test.each([
  [pkgFile("protocol", "src/index.ts"), "package-protocol"],
  [pkgFile("hub", "src/main.ts"), "package-hub"],
  [pkgFile("app", "src/display.ts"), "package-app"],
  [
    pkgFile("dispatcher", "src/handlers/route-work-order.ts"),
    "package-dispatcher",
  ],
  [pkgFile("harness", "src/main.ts"), "package-harness"],
  [pkgFile("integration", "src/main.ts"), "package-integration"],
] as const)(
  "on Jig's catalog a one-file change to %s selects neither drive-pr nor website",
  (file, areaId) => {
    const plan = planOf(file);
    expect(plan.areas).toContain(areaId);
    expect(plan.areas).not.toContain("drive-pr");
    expect(plan.areas).not.toContain("website");
    expect(plan.areas).not.toContain("tools-procedures");
    // Every test leg is narrowed to the packages' own test directories, plus
    // the test files the walk reaches (a test spelling the file's full path).
    const reached = testReach([file], tracked, cachedReader).tests.map(
      (test) => `./${test}`,
    );
    const legs = testsOf(plan.matrix);
    expect(legs.length).toBeGreaterThan(0);
    for (const leg of legs)
      for (const path of leg.paths?.split(" ") ?? [undefined]) {
        if (path?.endsWith("/") === false) expect(reached).toContain(path);
        else expect(path).toMatch(/^\.\/(?:tools\/)?packages\//);
      }
  },
);

test("on Jig's catalog a protocol change also runs the packages that depend on it", () => {
  const plan = planOf(pkgFile("protocol", "src/index.ts"));
  expect(plan.areas).toEqual(
    expect.arrayContaining(["package-protocol", "package-dispatcher"]),
  );
  const paths = testsOf(plan.matrix).flatMap(
    (leg) => leg.paths?.split(" ") ?? [],
  );
  // The packages' own replays run under the package gate, not these legs.
  expect(paths).toContain("./tools/packages/");
  expect(paths).not.toContain(`./${"packages"}/dispatcher/`);
});

test("on Jig's catalog negative controls still select real importers, drive-pr spawns and cross-boundary imports", () => {
  // 1. A package's replay test importing its handler is the package gate's,
  // never the root suite's.
  expect(
    testReach(
      [pkgFile("dispatcher", "src/handlers/route-work-order.ts")],
      tracked,
      cachedReader,
    ).tests,
  ).not.toContain(`${"packages"}/dispatcher/replay/route-work-order.test.ts`);
  // 2. Real drive-pr tests spawning drive.ts.
  const driveReach = testReach(
    [`plugin/skills/drive-pr/scripts/${"drive"}.ts`],
    tracked,
    cachedReader,
  ).tests;
  expect(driveReach).toContain(
    "plugin/skills/drive-pr/__tests__/actor.test.ts",
  );
  expect(
    driveReach.filter((t) => t.startsWith("plugin/skills/drive-pr/")).length,
  ).toBeGreaterThan(MAX_NARROW_SEPARATE_TESTS);
  // 3. An injected cross-boundary import from plugin into packages/ still reaches.
  const hubMain = pkgFile("hub", "src/main.ts");
  const injected = "plugin/skills/drive-pr/__tests__/injected-boundary.test.ts";
  const injectedReach = testReach([hubMain], [...tracked, injected], (file) =>
    // Rooted from the test's directory, without the extension, so only import
    // resolution (not the text matcher) can reach it.
    file === injected
      ? `import "../../../../${hubMain.replace(/\.ts$/, "")}";\n`
      : cachedReader(file),
  );
  expect(injectedReach.tests).toContain(injected);
  // 4. Real importers of plugin/hub/storage/schema.ts.
  const schemaReach = testReach(
    [`plugin/hub/storage/${"schema"}.ts`],
    tracked,
    cachedReader,
  ).tests;
  expect(schemaReach).toContain("plugin/hub/__tests__/hub-command.test.ts");
  expect(schemaReach).toContain(
    "plugin/hub/core/__tests__/apply-deliveries.test.ts",
  );
}, 30_000);

test("on Jig's catalog tools/design, tools/packages and tools/procedures route to their own suites", () => {
  const designFile = `tools/design/${"verify-hub-protocol"}.ts`;
  const design = planOf(designFile);
  expect(design.areas).toEqual(["tools-design"]);
  // Its own directory, then the test files outside it the walk reaches.
  const designReached = testReach([designFile], tracked, cachedReader)
    .tests.filter((test) => !test.startsWith("tools/design/"))
    .map((test) => `./${test}`);
  expect(testsOf(design.matrix)).toEqual([
    {
      part: "tests",
      shard: "1/1",
      paths: ["./tools/design/", ...designReached].join(" "),
    },
  ]);
  // A path overlaps a directory when either one holds the other.
  const overlaps = (path: string | undefined, dir: string) =>
    path === undefined || path.startsWith(dir) || dir.startsWith(path);
  const procedures = planOf(`tools/procedures/${"canonical"}.ts`);
  expect(procedures.areas).toContain("tools-procedures");
  const procedureLegs = testsOf(procedures.matrix);
  expect(procedureLegs).not.toEqual(wholeSuite);
  for (const leg of procedureLegs)
    for (const path of leg.paths?.split(" ") ?? [undefined])
      expect(overlaps(path, "./tools/procedures/")).toBe(false);
  const packagesTool = planOf(`tools/packages/${"check"}.ts`);
  expect(packagesTool.areas).toContain("tools-packages");
  expect(packagesTool.areas).not.toContain("tools");
  const pkgPaths = testsOf(packagesTool.matrix)[0]?.paths?.split(" ") ?? [];
  expect(pkgPaths).toContain("./tools/packages/");
  expect(pkgPaths).not.toContain("./tools/");
  // The remaining tools run their own directories, not the split-off ones.
  const launcher = planOf(`tools/launcher/${"branch"}.ts`);
  expect(launcher.areas).toEqual(["tools"]);
  const launcherPaths = testsOf(launcher.matrix)[0]?.paths?.split(" ") ?? [];
  expect(launcherPaths).toContain("./tools/launcher/");
  for (const dir of [
    "./tools/design/",
    "./tools/packages/",
    "./tools/procedures/",
  ])
    expect(launcherPaths.some((path) => overlaps(path, dir))).toBe(false);
});

test("on Jig's catalog changes to the catalog or test-selection code run the full suite and every separate suite", () => {
  for (const file of [
    ".config/change-areas.yaml",
    "scripts/test-reach.ts",
    "scripts/area-validation.ts",
    "scripts/change-areas.ts",
    "scripts/gates-narrow.ts",
    "scripts/gates.ts",
  ]) {
    const plan = planOf(file);
    expect(testsOf(plan.matrix)).toEqual(wholeSuite);
    expect(plan.areas).toEqual(
      expect.arrayContaining(["drive-pr", "tools-procedures", "website"]),
    );
  }
});

test("on Jig's catalog a change to the steward script also runs the dispatcher suite that copies it", () => {
  // Built in parts: a test that spelled the file's name would depend on it.
  const script = `plugin/skills/${"steward"}/scripts/${"steward"}.ts`;
  // The dispatcher's runtime installs a copy of this script and checks its
  // imports, and that production reference is invisible to the test walk,
  // so only the catalog's edge selects the dispatcher's tests.
  expect(ciTestDirs([script], jig)).toContain("plugin/dispatch/");
});

test("on Jig's catalog an unmatched file, or code no own tests cover, runs every shard and every separate suite", () => {
  expect(
    testLegs("plugin/skills/explain/scripts/sheet.ts", "stray-file.xyz"),
  ).toEqual(wholeSuite);
  expect(testLegs("plugin/jig.ts")).toEqual(wholeSuite);
  expect(testLegs("package.json")).toEqual(wholeSuite);
  const unmatched = planOf("stray-file.xyz");
  expect(unmatched).toMatchObject({
    seedAreas: [],
    unmatched: ["stray-file.xyz"],
  });
  for (const change of [unmatched, planOf("plugin/jig.ts")])
    expect(change.areas).toEqual(
      expect.arrayContaining(["drive-pr", "dashboard-browser", "website"]),
    );
});

test("on Jig's catalog an isolated plugin sub-area stays in the area profile without triggering website, drive-pr or dashboard-browser", () => {
  for (const [file, ownDir] of [
    [
      "plugin/skills/plan-epic/scripts/plan-epic.ts",
      "./plugin/skills/plan-epic/",
    ],
    ["plugin/skills/fix-ci/scripts/parse-log.ts", "./plugin/skills/fix-ci/"],
    ["plugin/skills/followup/scripts/followup.ts", "./plugin/skills/followup/"],
  ] as const) {
    const plan = planOf(file);
    expect(plan.validation).toMatchObject({ profiles: ["area"] });
    expect(plan.areas).not.toContain("website");
    expect(plan.areas).not.toContain("drive-pr");
    expect(plan.areas).not.toContain("dashboard-browser");
    const legs = testsOf(plan.matrix);
    expect(legs).not.toEqual(wholeSuite);
    expect(legs[0]?.paths?.split(" ")).toContain(ownDir);
  }
});

test("on Jig's catalog the dashboard browser suite runs for dashboard, contract, served page and whole-suite changes, not for a package change", async () => {
  const { SKIP_SEPARATE_ENV, skippedSuites, testArgs } = await import(
    "./gates.ts"
  );
  for (const file of [
    "dashboard/src/main.tsx",
    "dashboard/browser/browser.test.ts",
    "plugin/dispatch/lib/dashboard-contract.ts",
    "plugin/dispatch/lib/dashboard-relay-contract.ts",
    "plugin/dispatch/dashboard-page/index.html",
    "plugin/dispatch/dashboard.ts",
  ]) {
    const plan = planOf(file);
    expect(plan.areas).toContain("dashboard-browser");
    // The change runs the reached tests, not the whole suite, and no leg
    // names a browser suite file or directory.
    expect(runsWholeSuite(plan.matrix)).toBe(false);
    const legs = testsOf(plan.matrix);
    expect(legs.length).toBeGreaterThan(0);
    for (const leg of legs) {
      const paths = (leg.paths ?? "").split(" ").filter(Boolean);
      expect(paths.length).toBeGreaterThan(0);
      expect(
        paths.some(
          (p) =>
            p === "./dashboard/browser/" ||
            p.startsWith("./dashboard/browser/"),
        ),
      ).toBe(false);
    }
  }
  // Dashboard unit tests stay in the gate set, whose leg runs
  // `./dashboard/` recursively; the separate suite's ignore pattern is what
  // leaves the browser files out, so the effective gate-set selection keeps
  // a dashboard unit test and excludes a browser test.
  const srcPlan = planOf("dashboard/src/main.tsx");
  const paths =
    testsOf(srcPlan.matrix)[0]?.paths?.split(" ").filter(Boolean) ?? [];
  expect(paths).toContain("./dashboard/");
  const skipped = skippedSuites("linux", { [SKIP_SEPARATE_ENV]: "1" }, () =>
    separateSuites(jig),
  );
  expect(skipped).toContain("dashboard/browser/**");
  const args = testArgs(skipped, [], paths);
  expect(args).toContain("--path-ignore-patterns=dashboard/browser/**");
  const ignores = args
    .filter((arg) => arg.startsWith("--path-ignore-patterns="))
    .map((arg) => new Bun.Glob(arg.slice("--path-ignore-patterns=".length)));
  const selected = (file: string) =>
    paths.some((p) =>
      p.endsWith("/") ? file.startsWith(p.slice(2)) : file === p.slice(2),
    ) && !ignores.some((glob) => glob.match(file));
  expect(selected("dashboard/src/api.test.ts")).toBe(true);
  expect(selected("dashboard/browser/browser.test.ts")).toBe(false);
  // A one-file package change does not select the browser suite.
  const pkgPlan = planOf("packages/app/src/display.ts");
  expect(pkgPlan.areas).not.toContain("dashboard-browser");
  // Whole-suite changes select the browser suite.
  expect(planOf("package.json").areas).toContain("dashboard-browser");
  expect(runsWholeSuite(planOf("package.json").matrix)).toBe(true);
});

test("on Jig's catalog pruned site-sources do not trigger website for audit tests or sheet-kit, while website inputs still do", () => {
  for (const file of [
    "plugin/skills/audit/__tests__/score.test.ts",
    "plugin/skills/decide/scripts/sheet-kit/html.ts",
  ]) {
    const plan = planOf(file);
    expect(plan.validation).toMatchObject({ profiles: ["area"] });
    expect(plan.areas).not.toContain("website");
  }
  expect(planOf("plugin/skills/audit/profiles.yaml").areas).toContain(
    "website",
  );
  expect(planOf("plugin/skills/audit/scripts/lib/criteria.ts").areas).toContain(
    "website",
  );
});

test("on Jig's catalog a test preload runs every shard and every separate suite", () => {
  const { matrix, areas } = planOf(
    "plugin/skills/resolve-review-comments/__tests__/preload.ts",
  );
  expect(testsOf(matrix)).toEqual(wholeSuite);
  expect(areas).toEqual(
    expect.arrayContaining(["drive-pr", "dashboard-browser", "website"]),
  );
});

test("on Jig's catalog a change to plugin/shared/outbound/budget.ts selects the tests that reach it, not the whole suite", () => {
  const target = "plugin/shared/outbound/budget.ts";
  const reach = testReach([target], tracked, cachedReader);
  expect(reach.everyRun).toEqual([]);
  const plan = planOf(target);
  expect(runsWholeSuite(plan.matrix)).toBe(false);
  const legs = testsOf(plan.matrix);
  expect(legs.length).toBeGreaterThan(0);
  for (const leg of legs) {
    expect(leg.paths).toBeDefined();
    expect(leg.paths?.split(" ")).toContain("./plugin/shared/__tests__/");
  }
  // The planned paths are the reached areas' own-test directories plus
  // every reached test outside them (other than the separate suites), not
  // the own-test directories alone.
  const planned = new Set(legs.flatMap((leg) => leg.paths?.split(" ") ?? []));
  const ownDirs = [...planned]
    .filter((path) => path.endsWith("/"))
    .map((path) => path.slice(2));
  const separateDirs = separateSuites(jig).map((pattern) =>
    pattern.slice(0, -2),
  );
  const outside = reach.tests.filter(
    (file) =>
      !ownDirs.some((dir) => file.startsWith(dir)) &&
      !separateDirs.some((dir) => file.startsWith(dir)),
  );
  expect(outside.length).toBeGreaterThan(0);
  expect(
    new Set(
      [...planned]
        .filter((path) => !path.endsWith("/"))
        .map((path) => path.slice(2)),
    ),
  ).toEqual(new Set(outside));
  for (const leg of legs) {
    const paths = new Set(leg.paths?.split(" ") ?? []);
    for (const file of outside) expect(paths.has(`./${file}`)).toBe(true);
  }
  const preload = planOf("lib/test-tmpdir-bun-preload.ts");
  expect(runsWholeSuite(preload.matrix)).toBe(true);
  // Every leg is the whole suite's, every shard included.
  expect(testsOf(preload.matrix)).toEqual(wholeSuite);
  expect(preload.areas).toEqual(
    expect.arrayContaining(["drive-pr", "website"]),
  );
});

test("Jig's catalog is refused when an own-tests command takes another shape", () => {
  const doc = readCatalog(join(root, CATALOG)) as Document;
  const edited = structuredClone(doc);
  const gc = edited.areas.gc;
  if (gc?.validation === undefined) throw new Error("no gc validation");
  gc.validation.ownTests = "bun test plugin/gc";
  expect(catalogProblems(edited).join("\n")).toContain(
    "gc: validation.ownTests must be",
  );
});

test("Jig's catalog keeps the review-risk generated check the gate set no longer runs directly", () => {
  // `gates` relies on check-generated-files to run this check, so the catalog
  // must keep the exact output and command that bind it.
  const doc = readCatalog(join(root, CATALOG)) as Document;
  expect(doc.areas["review-config"]?.generated).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        outputs: [".config/ai-review.yaml"],
        check: "bun scripts/review-risk.ts --check",
      }),
    ]),
  );
});
