import { expect, test } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { REPO_COMMAND_MAX_OUTPUT_BYTES } from "../plugin/shared/repo-commands.ts";
import { readCatalog } from "./change-areas.ts";

const root = resolve(import.meta.dir, "..");
const script = join(root, "scripts/validation-plan.ts");

function run(cwd: string, input: string) {
  return Bun.spawnSync([process.execPath, script], {
    cwd,
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Jig's plan for `files`, as drive-pr, review and fix-ci read it. */
function jigPlan(...files: string[]) {
  const result = run(root, `${files.join("\n")}\n`);
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString()).validation as {
    profiles: string[];
    localChecks: string[];
    verificationChecks: string[];
  };
}

const runsTests = (checks: string[]) =>
  checks.some((c) => c === "bun run gates" || c.startsWith("bun run test"));

test("the configured review command accepts Jig's catalog and runs the full gates for configuration", () => {
  const config = readCatalog(join(root, ".config/jig.yaml")) as {
    drive: { validation_plan_command?: string };
  };
  expect(config.drive.validation_plan_command).toBe(
    "bun scripts/validation-plan.ts",
  );
  const result = run(
    root,
    ".config/jig.yaml\npackages/harness/src/skills/drive-pr/drive.ts\n",
  );
  expectSpawnExit(result, 0);
  const plan = JSON.parse(result.stdout.toString());
  expect(plan.areas).toContain("drive-pr");
  expect(plan.reviewSkills).toEqual([]);
  expect(plan.postDeploy).toEqual([]);
  expect(plan.validation.profiles).toContain("deep");
  expect(plan.validation.localChecks).toContain("bun run gates");
  expect(plan.validation.verificationChecks[0]).toBe("bun run gates");
  expect(plan.validation.testbox.required).toBe(false);
});

test("a documentation-only change's plan names no test run", () => {
  const plan = jigPlan(
    "changes/a-note.md",
    "docs/LIFECYCLE.md",
    "design/plan.md",
  );
  expect(plan.profiles).toEqual(["docs"]);
  expect(plan.localChecks).toEqual(["bun run gates --fast"]);
  expect(runsTests(plan.localChecks)).toBe(false);
  expect(runsTests(plan.verificationChecks)).toBe(false);
});

test("a change to one skill runs that skill's own tests beside the quick gates", () => {
  const plan = jigPlan("packages/harness/src/skills/explain/sheet.ts");
  expect(plan.profiles).toEqual(["area"]);
  // The quick gates hold the typecheck and every generated-file check. The
  // harness that holds the script has its own checks, and the tests naming its
  // files elsewhere run too, as CI's legs select them.
  expect(plan.localChecks).toEqual([
    "bun run gates --fast",
    "bun run test ./tools/packages/harness/explain/ ./plugin/shared/__tests__/",
    "bun run test ./tools/packages/ ./tools/design/",
    "bun run test ./tools/packages/",
    "bun run test ./scripts/area-validation-jig-routing.test.ts ./scripts/validation-plan.test.ts",
  ]);
  expect(plan.verificationChecks).not.toContain("bun run gates");
  expect(plan.verificationChecks).toContain(
    "bun run test ./tools/packages/harness/explain/ ./plugin/shared/__tests__/",
  );
  // A generator whose source the change touches is owed a run.
  const generated = jigPlan("plugin/shared/repo-commands.ts");
  expect(generated.localChecks).toContain("bun tools/protocol/generate.ts");
  expect(generated.verificationChecks).toContain(
    "bun tools/protocol/generate.ts --check",
  );
});

test("a file no area matches, or code no area's own tests cover, runs the full gates", () => {
  for (const file of ["stray-file.xyz", "plugin/gc/bunfig.toml"]) {
    const plan = jigPlan("packages/harness/src/skills/explain/sheet.ts", file);
    expect(plan.profiles).toContain("deep");
    expect(plan.localChecks).toEqual(["bun run gates"]);
    expect(plan.verificationChecks).toEqual(["bun run gates"]);
  }
});

test("a change to a shared test preload runs the full gates through the configured command", () => {
  for (const file of [
    "lib/test-tmpdir-bun-preload.ts",
    "lib/test-reap-children-bun-preload.ts",
  ]) {
    const plan = jigPlan(file);
    expect(plan.profiles).toContain("deep");
    expect(plan.localChecks).toEqual(["bun run gates"]);
    expect(plan.verificationChecks).toEqual(["bun run gates"]);
  }
});

test("a change to a shared module names the tests that reach it outside its own tests", () => {
  // plugin/shared/evidence-record.ts is exercised by a tools/ test its own
  // tests do not hold; the plan must name that test, since a dispatched
  // gates run may narrow its own selection and leave the rest to CI.
  const plan = jigPlan("plugin/shared/evidence-record.ts");
  for (const checks of [plan.localChecks, plan.verificationChecks])
    expect(
      checks.some(
        (check) =>
          check.startsWith("bun run test ") &&
          check.split(" ").includes("./tools/packages/build.test.ts"),
      ),
    ).toBe(true);
});

test("a shared module reached by more tests than a printed plan can name runs the full gates within a repository command's output", () => {
  // plugin/shared/outbound/budget.ts reaches well over a thousand tests:
  // named twice, they would outgrow what a plan reader accepts.
  const result = run(root, "plugin/shared/outbound/budget.ts\n");
  expectSpawnExit(result, 0);
  expect(result.stdout.byteLength).toBeLessThan(REPO_COMMAND_MAX_OUTPUT_BYTES);
  const plan = JSON.parse(result.stdout.toString()).validation;
  expect(plan.localChecks).toEqual(["bun run gates"]);
  expect(plan.verificationChecks).toEqual(["bun run gates"]);
});

test("a preload whose link target the change deleted runs the full gates through the configured command", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-startup-plan-"));
  try {
    mkdirSync(join(dir, ".config"));
    mkdirSync(join(dir, "lib"));
    writeFileSync(
      join(dir, ".config/change-areas.yaml"),
      `profiles:
  area: {localChecks: [make quick], verificationChecks: [make quick]}
  deep: {localChecks: [make all], verificationChecks: [make all]}
areas:
  lib:
    title: Library
    category: library
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['lib/**', 'bunfig.toml']
    validation: {profile: area, ownTests: "bun run test ./lib/"}
`,
    );
    writeFileSync(
      join(dir, "bunfig.toml"),
      '[test]\npreload = ["./lib/preload.ts"]\n',
    );
    writeFileSync(join(dir, "lib/target.ts"), "export const x = 1;\n");
    symlinkSync("target.ts", join(dir, "lib/preload.ts"));
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      [
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit",
        "-qm",
        "seed",
      ],
    ])
      expectSpawnExit(Bun.spawnSync(["git", ...args], { cwd: dir }), 0);
    rmSync(join(dir, "lib/target.ts"));
    const result = run(dir, "lib/target.ts\n");
    expectSpawnExit(result, 0);
    const plan = JSON.parse(result.stdout.toString()).validation;
    expect(plan.profiles).toContain("deep");
    expect(plan.localChecks).toEqual(["make all"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review routing preserves closure, deduplication, deleted paths and strict schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-review-plan-"));
  try {
    mkdirSync(join(dir, ".config"));
    const path = join(dir, ".config/change-areas.yaml");
    const catalog = `profiles:
  full: {localChecks: [make check], verificationChecks: [make check]}
areas:
  core:
    title: Core
    category: library
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['core/**']
    reviewRisk: high
    review: {skills: [security]}
  app:
    title: App
    category: service
    workspace: []
    deployTier: none
    paths: ['app/**']
    impliedBy: [core]
    review: {skills: [security, contract]}
    postDeploy: [{action: Check deployment, when: after-merge, envs: [production]}]
`;
    writeFileSync(path, catalog);
    const result = run(dir, "core/deleted.ts\ncore/deleted.ts\n");
    expectSpawnExit(result, 0);
    const plan = JSON.parse(result.stdout.toString());
    expect(plan.seedAreas).toEqual(["core"]);
    expect(plan.areas).toEqual(["app", "core"]);
    expect(plan.reviewSkills).toEqual(["security", "contract"]);
    expect(plan.postDeploy).toHaveLength(1);
    expect(plan.validation.repositoryHooksRequired).toBe(true);
    expect(plan.validation.githubCiRequired).toBe(true);
    const empty = run(dir, "");
    expectSpawnExit(empty, 0);
    expect(JSON.parse(empty.stdout.toString()).areas).toEqual([]);
    writeFileSync(path, catalog.replace("reviewRisk: high", "reviewRisk: low"));
    expectSpawnExit(run(dir, "core/deleted.ts\n"), 2);
    writeFileSync(path, catalog.replace("reviewRisk: high", "reviews: []"));
    expectSpawnExit(run(dir, "core/deleted.ts\n"), 2);
    writeFileSync(
      path,
      catalog.replace("impliedBy: [core]", "impliedBy: [missing]"),
    );
    expectSpawnExit(run(dir, "core/deleted.ts\n"), 2);
    rmSync(path);
    expectSpawnExit(run(dir, "core/deleted.ts\n"), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const file of [
  "formal/JigFormal/Obligation.lean",
  "formal/JigFormal/Obligations.lean",
  "formal/JigFormal/DrivePr/LeaseFencing.lean",
  "formal/Main.lean",
  "plugin/shared/liveness.ts",
  "plugin/shared/__tests__/liveness.test.ts",
  "scripts/validation-plan.test.ts",
  "design/prototypes/relay-dashboard/src/model.test.tsx",
  "tools/formal/drive-pr-lease-conformance.test.ts",
  ".github/workflows/gates.yml",
  "formal/lean-toolchain",
  "formal/lean-toolchain.sha256",
  ".claude/skills/proof-review/SKILL.md",
  ".config/change-areas.yaml",
  "formal/AGENTS.md",
  "formal/README.md",
  "formal/lakefile.toml",
  "design/hub-verification.md",
  // Every form the test runner discovers (scripts/test-reach.ts, TEST_FILE).
  ...["test", "spec"].flatMap((kind) =>
    [".", "_"].flatMap((sep) =>
      ["js", "cjs", "mjs", "ts", "cts", "mts", "jsx", "tsx"].map(
        (ext) => `design/example${sep}${kind}.${ext}`,
      ),
    ),
  ),
]) {
  test(`proof review is required for ${file} alone`, () => {
    const result = run(root, `${file}\n`);
    expectSpawnExit(result, 0);
    const plan = JSON.parse(result.stdout.toString());
    expect(plan.areas).toContain("proof-obligations");
    expect(plan.reviewSkills).toContain("proof-review");
    // The Lean-equipped formal proofs job runs for the formal-proofs area.
    expect(plan.areas).toContain("formal-proofs");
  });
}

for (const file of ["design/example.fixture.ts", "design/test.ts"]) {
  test(`proof review is not required for ${file} alone`, () => {
    const result = run(root, `${file}\n`);
    expectSpawnExit(result, 0);
    const plan = JSON.parse(result.stdout.toString());
    expect(plan.areas).not.toContain("proof-obligations");
    expect(plan.reviewSkills ?? []).not.toContain("proof-review");
  });
}
