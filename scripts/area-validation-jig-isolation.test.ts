import { expect, test } from "bun:test";
import { join } from "node:path";
import { runsWholeSuite, separateSuites } from "./area-validation.ts";
import {
  CATALOG,
  catalogProblems,
  type Document,
  readCatalog,
} from "./change-areas.ts";
import {
  cachedReader,
  jig,
  planOf,
  root,
  testsOf,
  tracked,
  wholeSuite,
} from "./area-validation-jig-fixture.ts";
import { testReach } from "./test-reach.ts";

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
