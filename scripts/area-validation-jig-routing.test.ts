import { expect, test } from "bun:test";
import { ciTestDirs, MAX_NARROW_SEPARATE_TESTS } from "./area-validation.ts";
import {
  cachedReader,
  jig,
  pkgFile,
  planOf,
  testLegs,
  testsOf,
  tracked,
  wholeSuite,
} from "./area-validation-jig-fixture.ts";
import { testReach } from "./test-reach.ts";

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
