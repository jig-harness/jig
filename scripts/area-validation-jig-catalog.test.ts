import { expect, test } from "bun:test";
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
    // the contract and model checks in tools/, plus the test files the walk
    // reaches (a test spelling the file's path).
    const reached = testReach([file], tracked, cachedReader).tests.map(
      (test) => `./${test}`,
    );
    const packagePaths =
      /^\.\/(?:packages|tools\/packages|tools\/design|tools\/formal)\//;
    const legs = testsOf(plan.matrix);
    expect(legs.length).toBeGreaterThan(0);
    for (const leg of legs)
      for (const path of leg.paths?.split(" ") ?? [undefined]) {
        if (path?.endsWith("/") === false) {
          expect(reached).toContain(path);
          // A reached test outside the package paths is listed only because
          // its code names the changed file; check that separately, so a
          // broadened walk cannot put an unrelated file anywhere in the leg.
          if (!packagePaths.test(path))
            expect(cachedReader(path.slice(2))).toContain(
              file.replace(/\.[^./]+$/, ""),
            );
        } else expect(path).toMatch(packagePaths);
      }
  },
);

test("on Jig's catalog a protocol change also runs the packages that depend on it", () => {
  const plan = planOf(pkgFile("protocol", "src/index.ts"));
  // Every package whose manifest depends on the protocol, not only the
  // dispatcher: the package gate selects these dependents from the manifests.
  expect(plan.areas).toEqual(
    expect.arrayContaining([
      "package-protocol",
      "package-harness",
      "package-hub",
      "package-app",
      "package-dispatcher",
      "package-front",
      "package-integration",
    ]),
  );
  const paths = testsOf(plan.matrix).flatMap(
    (leg) => leg.paths?.split(" ") ?? [],
  );
  // The packages' own replays run under the package gate, not these legs.
  expect(paths).toContain("./tools/packages/");
  // package-hub's own tests own ./tools/formal/, reached only through its
  // dependency on the protocol.
  expect(paths).toContain("./tools/formal/");
  expect(paths).not.toContain(`./${"packages"}/dispatcher/`);
});
