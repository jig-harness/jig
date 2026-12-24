import { expect, test } from "bun:test";
import { resolve } from "node:path";
import type { Catalog as SharedCatalog } from "../plugin/shared/change-areas/catalog.ts";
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
  separateSuites,
  TEST_PATH,
  untestedFiles,
  withoutSuites,
} from "./area-validation.ts";
import { POSIX_ONLY_SUITES } from "./gates.ts";
import { REPO_COMMAND_MAX_OUTPUT_BYTES } from "../plugin/shared/repo-commands.ts";
import { validDocument } from "./change-areas.ts";
import { NO_REACH, type TestReach } from "./test-reach.ts";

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
  // The allowance follows the transitive closure CI uses, not a direct edge
  // alone: app implies bare and bare implies long, so owing app owes long.
  const transitive = structuredClone(enclosing);
  const bare = transitive.areas.bare;
  const transitiveLong = transitive.areas.long;
  if (!bare || !transitiveLong)
    throw new Error("fixture has no bare or long area");
  bare.impliedBy.push("app");
  transitiveLong.impliedBy.push("bare");
  expect(ownTestsProblems(transitive)).toEqual([]);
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
  // Jig's own: the drive-pr, procedures and website suites.
  expect(separateSuites(validDocument(root))).toEqual([
    "tools/drive-pr/**",
    "tools/procedures/**",
    "website/**",
  ]);
  // Only a narrowReach suite's ignore can be lifted for listed test files.
  expect(narrowSuites(fixture)).toEqual([]);
  const narrow = structuredClone(fixture);
  (narrow.areas.long?.validation as Record<string, unknown>).narrowReach = true;
  expect(narrowSuites(narrow)).toEqual(["long/**"]);
  expect(narrowSuites(validDocument(root))).toEqual(["tools/drive-pr/**"]);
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
      "tools/herdr/a.test.ts",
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
    "./packages/harness/src/budget/__tests__/a.test.ts",
    "./website/src/b.test.tsx",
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
