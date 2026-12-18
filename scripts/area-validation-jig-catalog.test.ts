import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { repoFiles } from "../lib/files.ts";
import {
  fullMatrix,
  MAX_NARROW_SEPARATE_TESTS,
  runsWholeSuite,
  separateSuites,
  ciTestDirs,
} from "./area-validation.ts";
import {
  CATALOG,
  catalogProblems,
  type Document,
  planChange,
  readCatalog,
  validDocument,
} from "./change-areas.ts";
import { fileReader, testReach } from "./test-reach.ts";

const root = resolve(import.meta.dir, "..");
const testsOf = (matrix: ReturnType<typeof fullMatrix>) =>
  matrix.include.filter((leg) => leg.part === "tests");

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
