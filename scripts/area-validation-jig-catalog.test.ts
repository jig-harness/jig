import { expect, test } from "bun:test";
import { readSnapshot } from "../tools/packages/boundaries.ts";
import { selectEvidence } from "../tools/packages/select.ts";
import {
  cachedReader,
  jig,
  leadsTo,
  pkgFile,
  planOf,
  testLegs,
  testsOf,
  tracked,
} from "./area-validation-jig-fixture.ts";
import { planChange } from "./change-areas.ts";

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
    expect(plan.areas).not.toContain("website");
    expect(plan.areas).not.toContain("tools-procedures");
    const dirs = [...extraDirs, "./tools/design/", "./tools/packages/"].sort();
    const legs = testsOf(plan.matrix);
    expect(legs.length).toBeGreaterThan(0);
    // Every shard carries the same paths.
    expect(new Set(legs.map((leg) => leg.paths)).size).toBe(1);
    const paths = legs[0]?.paths?.split(" ") ?? [];
    expect(paths.filter((path) => path.endsWith("/")).sort()).toEqual(dirs);
    // A test file listed beside the directories must itself lead to the change.
    const unrelated = paths
      .filter((path) => !path.endsWith("/"))
      .filter((path) => !leadsTo(path.slice(2), file, tracked, cachedReader));
    expect(unrelated).toEqual([]);
  },
);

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
