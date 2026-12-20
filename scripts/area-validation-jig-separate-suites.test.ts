import { expect, test } from "bun:test";
import { planOf, testsOf, wholeSuite } from "./area-validation-jig-fixture.ts";

test("on Jig's catalog pruned site-sources do not trigger website for audit tests or sheet-kit, while website inputs still do", () => {
  for (const file of [
    "tools/packages/harness/audit/score.test.ts",
    "packages/harness/src/skills/decide/sheet-kit/html.ts",
  ]) {
    const plan = planOf(file);
    expect(plan.validation).toMatchObject({ profiles: ["area"] });
    expect(plan.areas).not.toContain("website");
  }
  expect(planOf("plugin/skills/audit/profiles.yaml").areas).toContain(
    "website",
  );
  expect(
    planOf("packages/harness/src/skills/audit/lib/criteria.ts").areas,
  ).toContain("website");
});

test("on Jig's catalog a test preload runs every shard and every separate suite", () => {
  const { matrix, areas } = planOf(
    "plugin/skills/resolve-review-comments/__tests__/preload.ts",
  );
  expect(testsOf(matrix)).toEqual(wholeSuite);
  expect(areas).toEqual(expect.arrayContaining(["drive-pr", "website"]));
});
