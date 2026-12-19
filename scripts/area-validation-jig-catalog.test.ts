import { expect, test } from "bun:test";
import { MAX_NARROW_SEPARATE_TESTS } from "./area-validation.ts";
import {
  cachedReader,
  pkgFile,
  planOf,
  testLegs,
  testsOf,
  tracked,
} from "./area-validation-jig-fixture.ts";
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
  expect(paths).toContain("./plugin/gc/__tests__/integration.test.ts");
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
    // Every test leg is narrowed to the packages' own test directories and
    // tools/design's contract check, plus the test files the walk reaches (a
    // test spelling the file's full path).
    const reached = testReach([file], tracked, cachedReader).tests.map(
      (test) => `./${test}`,
    );
    const legs = testsOf(plan.matrix);
    expect(legs.length).toBeGreaterThan(0);
    for (const leg of legs)
      for (const path of leg.paths?.split(" ") ?? [undefined]) {
        if (path?.endsWith("/") === false) expect(reached).toContain(path);
        else
          expect(path).toMatch(
            /^\.\/(?:packages|tools\/packages|tools\/design)\//,
          );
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
