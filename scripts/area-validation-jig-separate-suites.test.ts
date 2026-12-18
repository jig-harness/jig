import { expect, test } from "bun:test";
import { runsWholeSuite, separateSuites } from "./area-validation.ts";
import {
  jig,
  planOf,
  testsOf,
  wholeSuite,
} from "./area-validation-jig-fixture.ts";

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
