/**
 * Author-side review catalog resolution when a consumer declares catalog field
 * extensions in `.config/jig.yaml` (`drive.change_areas_fields`) without a
 * custom `drive.validation_plan_command` wrapper.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  cleanupFixtures,
  fixture,
  git,
  review,
  setup,
  touch,
} from "./review-fixture.ts";

setDefaultTimeout(30000);
afterEach(cleanupFixtures);

const EXTENDED_CATALOG = `profiles:
  deep:
    localChecks: ["echo local"]
    verificationChecks: ["echo verify"]
areas:
  core:
    title: "Core"
    category: library
    paths: ["src/**"]
    workspace: []
    impliedBy: []
    deployTier: none
    reviewRisk: high
    owners: ["platform"]
    validation:
      profile: deep
      separateSuite: true
    review:
      skills: ["security-review"]
`;

const BASE_JIG_CONFIG = `repository:
  base_branch: main
drive:
  change_areas_catalog: .config/change-areas.yaml
  change_areas_fields:
    area:
      reviewRisk: [high]
      owners: "string[]"
    validation:
      separateSuite: boolean
`;

function extendedFixture(
  jigConfig = BASE_JIG_CONFIG,
  catalog = EXTENDED_CATALOG,
): string {
  const root = fixture(false);
  git(root, "checkout", "main");
  writeFileSync(join(root, ".config/jig.yaml"), jigConfig);
  writeFileSync(join(root, ".config/change-areas.yaml"), catalog);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/app.ts"), "export const v = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "configure catalog with extensions");
  git(root, "checkout", "change");
  git(root, "merge", "--ff-only", "main");
  return root;
}

test("author-side review loads a catalog with declared extensions without a validation_plan_command wrapper", () => {
  const root = extendedFixture();
  touch(root, "src/app.ts");
  const state = setup(root, "src/app.ts");
  const result = review(root, ["catalog", state.session]);
  expectSpawnExit(result, 0);
  const plan = JSON.parse(result.stdout);
  expect(plan.seedAreas).toEqual(["core"]);
  expect(plan.areas).toEqual(["core"]);
  expect(plan.reviewSkills).toEqual(["security-review"]);
  expect(plan.validation).toBeNull();
});

test("author-side review still rejects an undeclared field and an invalid extension value, naming area and field", () => {
  const undeclared = extendedFixture(
    BASE_JIG_CONFIG,
    EXTENDED_CATALOG.replace(
      "    reviewRisk: high\n",
      "    reviewRisk: high\n    reviewRisks: high\n",
    ).replace(
      "      separateSuite: true\n",
      "      separateSuite: true\n      extraFlag: true\n",
    ),
  );
  touch(undeclared, "src/app.ts");
  const badState = setup(undeclared, "src/app.ts");
  const badResult = review(undeclared, ["catalog", badState.session]);
  expectSpawnExit(badResult, 1);
  expect(badResult.stderr).toContain("core: unknown field `reviewRisks`");
  expect(badResult.stderr).toContain(
    "core: unknown field `validation.extraFlag`",
  );

  const wrongValue = extendedFixture(
    BASE_JIG_CONFIG,
    EXTENDED_CATALOG.replace("reviewRisk: high", "reviewRisk: low"),
  );
  touch(wrongValue, "src/app.ts");
  const wrongState = setup(wrongValue, "src/app.ts");
  const wrongResult = review(wrongValue, ["catalog", wrongState.session]);
  expectSpawnExit(wrongResult, 1);
  expect(wrongResult.stderr).toContain(
    'core: reviewRisk `"low"` is not one of high',
  );
});

test("author-side review rejects malformed drive.change_areas_fields configuration", () => {
  const root = extendedFixture(
    `repository:
  base_branch: main
drive:
  change_areas_catalog: .config/change-areas.yaml
  change_areas_fields:
    area:
      paths: string
`,
  );
  touch(root, "src/app.ts");
  const state = setup(root, "src/app.ts");
  const result = review(root, ["catalog", state.session]);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain("drive.change_areas_fields.area.paths");
  expect(result.stderr).toContain("built-in");
});

test("author-side review reads drive.change_areas_fields from the base snapshot, never the reviewed branch", () => {
  const root = extendedFixture(
    `repository:
  base_branch: main
drive:
  change_areas_catalog: .config/change-areas.yaml
`,
  );
  // Attempt to declare the extension only on the reviewed branch: base policy still refuses it.
  writeFileSync(join(root, ".config/jig.yaml"), BASE_JIG_CONFIG);
  touch(root, "src/app.ts");
  const state = setup(root, "src/app.ts", ".config/jig.yaml");
  const result = review(root, ["catalog", state.session]);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain("core: unknown field `reviewRisk`");
});
