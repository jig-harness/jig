import { beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { VALIDATION_PLAN_SHAPE } from "../plugin/shared/repo-command-shapes.ts";
import { REPO_COMMAND_MAX_OUTPUT_BYTES } from "../plugin/shared/repo-commands.ts";
import { matches } from "../plugin/shared/shapes.ts";
import { readCatalog, resolveAreas, validCatalog } from "./change-areas.ts";
import { TEST_FILE } from "./test-reach.ts";
import { validationPlanner } from "./validation-plan.ts";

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

interface Printed {
  changedFiles: string[];
  seedAreas: string[];
  areas: string[];
  flags?: Record<string, true>;
  postDeploy?: unknown[];
  review?: Array<{ area: string; skills: string[] }>;
  reviewSkills?: string[];
  linear?: { labels: string[]; flags: string[] };
  generated?: Array<{
    area: string;
    outputs?: string[];
    source?: string[];
    command: string;
    check: string;
  }>;
  validation: {
    sourceAreas?: string[];
    profiles: string[];
    localChecks: string[];
    verificationChecks: string[];
    testbox: {
      required: boolean;
      command?: string | null;
      warmupCommand?: string | null;
      reason?: string | null;
      requiredBy?: Array<{ area: string; files: string[] }>;
    };
    repositoryHooksRequired: boolean;
    githubCiRequired: boolean;
  };
}

/** What the command prints for the changed paths in `input`, with exit 0 and empty stderr. */
function printed(input: string, cwd = root): Printed {
  const result = run(cwd, input);
  expectSpawnExit(result, 0);
  expect(result.stderr.toString()).toBe("");
  const out: unknown = JSON.parse(result.stdout.toString());
  expect(matches(VALIDATION_PLAN_SHAPE, out)).toBe(true);
  return out as Printed;
}

/** What the command prints to stderr on a fatal error (exit 2, empty stdout). */
function failed(cwd: string, input: string): string {
  const result = run(cwd, input);
  expectSpawnExit(result, 2);
  expect(result.stdout.toString()).toBe("");
  const stderr = result.stderr.toString().trim();
  expect(stderr.length).toBeGreaterThan(0);
  return stderr;
}

/**
 * Every string a small regular expression matches. The source may hold only
 * letters, digits, escaped punctuation, `[...]` sets without ranges,
 * `(?:a|b)` groups and `?`, and must end with `$`; anything else throws, so a
 * grammar outside that subset fails the tests instead of being read short.
 */
function everyMatch(pattern: RegExp): string[] {
  const fail = (why: string): never => {
    throw new Error(`${pattern}: ${why}`);
  };
  if (pattern.flags !== "" || !pattern.source.endsWith("$"))
    fail("expected no flags and a trailing $");
  const source = pattern.source.slice(0, -1);
  let at = 0;
  const atom = (): string[] => {
    const char = source[at++] as string;
    if (char === "\\" && /[^\w\s]/.test(source[at] ?? "a"))
      return [source[at++] as string];
    if (char === "[") {
      const end = source.indexOf("]", at);
      const set = source.slice(at, end);
      if (end < 0 || !/^[\w.]+$/.test(set)) fail(`unsupported set at ${at}`);
      at = end + 1;
      return [...set];
    }
    if (char === "(" && source.startsWith("?:", at)) {
      at += 2;
      const inner = alternatives();
      if (source[at++] !== ")") fail(`unclosed group before ${at}`);
      return inner;
    }
    if (/\w/.test(char)) return [char];
    return fail(`unsupported ${JSON.stringify(char)} at ${at - 1}`);
  };
  const sequence = (): string[] => {
    let words = [""];
    while (at < source.length && source[at] !== "|" && source[at] !== ")") {
      let next = atom();
      if (source[at] === "?") {
        at++;
        next = ["", ...next];
      }
      words = words.flatMap((word) => next.map((part) => word + part));
    }
    return words;
  };
  const alternatives = (): string[] => {
    const words = sequence();
    while (source[at] === "|") {
      at++;
      words.push(...sequence());
    }
    return words;
  };
  const words = alternatives();
  if (at !== source.length) fail(`unread input at ${at}`);
  return words;
}

/** The file name endings the test runner discovers (scripts/test-reach.ts). */
const TEST_SUFFIXES = everyMatch(TEST_FILE);

// The command's own planner, warmed once for the Jig-catalog group below so
// each test does not re-parse the repository in a fresh child process. Every
// command outcome kind still runs through the real command (`run` / `printed`
// / `failed`): the small-fixture table checks exit 0, empty stderr, output
// size, `VALIDATION_PLAN_SHAPE`, and exact whole-response equality across
// multi-path docs-only, skill+generators with reached tests, unmatched and
// untested paths alone and after a covered companion, first and second
// readable preloads, broad-reach stdout budget fallback, proof-review direct
// and test-suffix (`_spec.jsx`) paths, non-proof `.fixture.ts` and bare
// `test.ts` lookalikes, and CRLF input; the dangling-preload and routing tests
// check exit 0, empty stderr, `VALIDATION_PLAN_SHAPE`, and their routing
// assertions, plus exit 2, empty stdout, and a diagnostic for invalid schema,
// graph, missing profiles, malformed YAML, and missing catalog; and the Jig
// CLI test checks byte-for-byte stdout parity alongside independent checks.
let planner: ReturnType<typeof validationPlanner> | undefined;
function planned(input: string): Printed {
  planner ??= validationPlanner(root);
  return JSON.parse(JSON.stringify(planner(input)));
}

/** Jig's plan for `files`, as drive-pr, review and fix-ci read it. */
const jigPlan = (...files: string[]) =>
  planned(`${files.join("\n")}\n`).validation;

const runsTests = (checks: string[]) =>
  checks.some((c) => c === "bun run gates" || c.startsWith("bun run test"));

describe("Jig's catalog through the warmed planner", () => {
  beforeAll(() => {
    // Warm the catalog, tracked file list, and parsed file cache once for the
    // planner-backed Jig tests without paying that cost when a filter runs
    // only standalone fixture or grammar tests.
    planned("changes/a-note.md\n");
  });

  test("a documentation-only change plans no test run", () => {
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

  test("a change to one skill plans that skill's own tests beside the quick gates", () => {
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
    expect(plan.verificationChecks).toEqual([
      "bun run gates --fast",
      "bun run deadcode",
      "bun run audit",
      "bun run quality",
      "bun run build",
      "bun run test ./tools/packages/harness/explain/ ./plugin/shared/__tests__/",
      "bun run test ./tools/packages/ ./tools/design/",
      "bun run test ./tools/packages/",
      "bun run test ./scripts/area-validation-jig-routing.test.ts ./scripts/validation-plan.test.ts",
    ]);
    // A generator whose source the change touches is owed a run.
    const generated = jigPlan("plugin/shared/repo-commands.ts");
    expect(generated.localChecks).toContain("bun tools/protocol/generate.ts");
    expect(generated.verificationChecks).toContain(
      "bun tools/protocol/generate.ts --check",
    );
  });

  test("a file no area matches, or code no area's own tests cover, plans the full gates", () => {
    for (const file of ["stray-file.xyz", "plugin/gc/bunfig.toml"]) {
      const plan = jigPlan(
        "packages/harness/src/skills/explain/sheet.ts",
        file,
      );
      expect(plan.profiles).toContain("deep");
      expect(plan.localChecks).toEqual(["bun run gates"]);
      expect(plan.verificationChecks).toEqual(["bun run gates"]);
    }
  });

  test("a change to either shared test preload in Jig's bunfig.toml plans the full gates", () => {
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

  test("a change to a shared module plans the tests that reach it outside its own tests", () => {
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

  test("a shared module reached by more tests than a printed plan can name plans the full gates within the command output limit", () => {
    // plugin/shared/outbound/budget.ts reaches well over a thousand tests:
    // named twice, they would outgrow what a plan reader accepts. The fixture
    // CLI test below also measures real subprocess stdout bytes on the same
    // fallback path.
    const out = planned("plugin/shared/outbound/budget.ts\n");
    expect(Buffer.byteLength(`${JSON.stringify(out)}\n`)).toBeLessThan(
      REPO_COMMAND_MAX_OUTPUT_BYTES,
    );
    const plan = out.validation;
    expect(plan.localChecks).toEqual(["bun run gates"]);
    expect(plan.verificationChecks).toEqual(["bun run gates"]);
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
    // Every form the test runner discovers, read from its own grammar.
    ...TEST_SUFFIXES.map((suffix) => `design/example${suffix}`),
  ]) {
    test(`proof review is required for ${file} alone`, () => {
      const plan = planned(`${file}\n`);
      expect(plan.areas).toContain("proof-obligations");
      expect(plan.reviewSkills).toContain("proof-review");
      // The Lean-equipped formal proofs job runs for the formal-proofs area.
      expect(plan.areas).toContain("formal-proofs");
    });
  }

  for (const file of ["design/example.fixture.ts", "design/test.ts"]) {
    test(`proof review is not required for ${file} alone`, () => {
      const plan = planned(`${file}\n`);
      expect(plan.areas).not.toContain("proof-obligations");
      expect(plan.reviewSkills ?? []).not.toContain("proof-review");
    });
  }
});

test("the configured review command accepts Jig's catalog and runs the full gates for configuration", () => {
  const config = readCatalog(join(root, ".config/jig.yaml")) as {
    drive: { validation_plan_command?: string };
  };
  expect(config.drive.validation_plan_command).toBe(
    "bun scripts/validation-plan.ts",
  );
  const input =
    ".config/jig.yaml\npackages/harness/src/skills/drive-pr/drive.ts\n";
  const plan = printed(input);
  expect(planned(input)).toEqual(plan);
  // A plan the reach walk narrows goes the whole real way through the
  // configured command, matches `planned` byte for byte on stdout, and is also
  // checked independently for CRLF parsing and the narrowed profile.
  const walked = "packages/harness/src/skills/explain/sheet.ts\r\n\r\n";
  const walkedRun = run(root, walked);
  expectSpawnExit(walkedRun, 0);
  expect(walkedRun.stderr.toString()).toBe("");
  expect(walkedRun.stdout.toString()).toBe(
    `${JSON.stringify(planned(walked))}\n`,
  );
  const walkedOut: unknown = JSON.parse(walkedRun.stdout.toString());
  expect(matches(VALIDATION_PLAN_SHAPE, walkedOut)).toBe(true);
  const walkedPlan = walkedOut as Printed;
  expect(walkedPlan.changedFiles).toEqual([
    "packages/harness/src/skills/explain/sheet.ts",
  ]);
  expect(walkedPlan.validation.profiles).toEqual(["area"]);
  expect(walkedPlan.reviewSkills).toEqual([]);
  // So does one that asks for a proof review (a deep-profile file avoids a
  // second cold reach walk in a child process while still exercising the real
  // command's proof-review output).
  const proofCli = ".config/change-areas.yaml\n";
  const provedCli = printed(proofCli);
  expect(provedCli.areas).toContain("proof-obligations");
  expect(provedCli.areas).toContain("formal-proofs");
  expect(provedCli.reviewSkills).toContain("proof-review");
  expect(planned(proofCli)).toEqual(provedCli);
  expect(plan.areas).toContain("drive-pr");
  expect(plan.reviewSkills).toEqual([]);
  expect(plan.postDeploy).toEqual([]);
  expect(plan.validation.profiles).toContain("deep");
  expect(plan.validation.localChecks).toContain("bun run gates");
  expect(plan.validation.verificationChecks[0]).toBe("bun run gates");
  expect(plan.validation.testbox.required).toBe(false);
});

test("the configured command prints exact plans for every answer kind in a small fixture repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-cli-plan-"));
  try {
    mkdirSync(join(dir, ".config"), { recursive: true });
    mkdirSync(join(dir, "fx-docs"), { recursive: true });
    mkdirSync(join(dir, "fx-skill/tests"), { recursive: true });
    mkdirSync(join(dir, "fx-lib/tests"), { recursive: true });
    mkdirSync(join(dir, "fx-proof/tests"), { recursive: true });
    mkdirSync(join(dir, "fx-uncovered"), { recursive: true });
    mkdirSync(join(dir, "fx-outside"), { recursive: true });
    mkdirSync(join(dir, "fx-shared/own"), { recursive: true });
    // Each broad-reach test path stays well under Windows MAX_PATH while
    // enough paths together exceed MAX_REACHED_TESTS_LENGTH (and, if uncapped,
    // exceed REPO_COMMAND_MAX_OUTPUT_BYTES across local + verification lists).
    const longDir = `m/${"a".repeat(65)}/${"b".repeat(65)}`;
    mkdirSync(join(dir, longDir), { recursive: true });

    writeFileSync(
      join(dir, ".config/change-areas.yaml"),
      `profiles:
  docs: {localChecks: [make quick], verificationChecks: [make quick-verify]}
  area: {localChecks: [make quick], verificationChecks: [make quick-verify]}
  deep: {localChecks: [make all], verificationChecks: [make all-verify]}
areas:
  docs:
    title: Docs
    category: docs
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['fx-docs/**']
    validation: {profile: docs}
  skill:
    title: Skill
    category: skill
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['fx-skill/**']
    validation: {profile: area, ownTests: "bun run test ./fx-skill/tests/"}
    generated:
      - outputs: ['fx-skill/gen-out.txt']
        source: ['fx-skill/gen-src.ts']
        command: 'make gen'
        check: 'make gen-check'
      - outputs: ['fx-skill/idle-out.txt']
        source: ['fx-skill/idle-src.ts']
        command: 'make idle-gen'
        check: 'make idle-gen-check'
  lib:
    title: Library
    category: library
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['fx-lib/**', 'bunfig.toml']
    validation: {profile: area, ownTests: "bun run test ./fx-lib/tests/"}
  shared:
    title: Shared
    category: library
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['fx-shared/**']
    validation: {profile: area, ownTests: "bun run test ./fx-shared/own/"}
  proof:
    title: Proof
    category: infra
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['fx-proof/**', '**/*{.test,.spec,_test,_spec}.{js,cjs,mjs,ts,cts,mts,jsx,tsx}']
    review: {skills: [proof-review]}
    validation: {profile: area, ownTests: "bun run test ./fx-proof/tests/"}
  uncovered:
    title: Uncovered
    category: tooling
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['fx-uncovered/**']
    validation: {profile: area}
`,
    );
    writeFileSync(
      join(dir, "bunfig.toml"),
      '[test]\npreload = ["./fx-lib/boot-preload.ts", "./fx-lib/second-preload.ts"]\n',
    );
    writeFileSync(join(dir, "fx-docs/note.md"), "# note\n");
    writeFileSync(join(dir, "fx-docs/lifecycle.md"), "# lifecycle\n");
    writeFileSync(join(dir, "fx-docs/plan.md"), "# plan\n");
    writeFileSync(join(dir, "fx-skill/gen-src.ts"), "export const s = 1;\n");
    writeFileSync(join(dir, "fx-skill/gen-out.txt"), "generated\n");
    writeFileSync(join(dir, "fx-skill/idle-src.ts"), "export const u = 1;\n");
    writeFileSync(join(dir, "fx-skill/idle-out.txt"), "idle\n");
    writeFileSync(
      join(dir, "fx-skill/tests/skill.test.ts"),
      'import "../gen-src.ts";\n',
    );
    writeFileSync(
      join(dir, "fx-outside/uses-skill.test.ts"),
      'import "../fx-skill/gen-src.ts";\n',
    );
    writeFileSync(join(dir, "fx-lib/boot-preload.ts"), "export const p = 1;\n");
    writeFileSync(
      join(dir, "fx-lib/second-preload.ts"),
      "export const p2 = 2;\n",
    );
    writeFileSync(join(dir, "fx-lib/plain-mod.ts"), "export const q = 1;\n");
    writeFileSync(join(dir, "fx-lib/example_spec.jsx"), "export {};\n");
    writeFileSync(
      join(dir, "fx-lib/sample.fixture.ts"),
      "export const f = 1;\n",
    );
    writeFileSync(join(dir, "fx-lib/test.ts"), "export const t = 1;\n");
    writeFileSync(
      join(dir, "fx-lib/tests/lib.test.ts"),
      'import "../plain-mod.ts";\n',
    );
    writeFileSync(join(dir, "fx-proof/proof-mod.ts"), "export const h = 1;\n");
    writeFileSync(
      join(dir, "fx-proof/tests/proof.test.ts"),
      'import "../proof-mod.ts";\n',
    );
    writeFileSync(
      join(dir, "fx-outside/uses-proof.test.ts"),
      'import "../fx-proof/proof-mod.ts";\n',
    );
    writeFileSync(join(dir, "fx-uncovered/untested.toml"), "flag = true\n");
    writeFileSync(join(dir, "fx-shared/wide-mod.ts"), "export const w = 1;\n");
    writeFileSync(
      join(dir, "fx-shared/own/wide.test.ts"),
      'import "../wide-mod.ts";\n',
    );
    const samplePathLen = `./${longDir}/r000.test.ts `.length;
    const broadCount =
      Math.ceil(REPO_COMMAND_MAX_OUTPUT_BYTES / (2 * samplePathLen)) + 5;
    for (let i = 0; i < broadCount; i++) {
      writeFileSync(
        join(dir, `${longDir}/r${String(i).padStart(3, "0")}.test.ts`),
        'import "../../../fx-shared/wide-mod.ts";\n',
      );
    }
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

    const skillGenerators = [
      {
        area: "skill",
        outputs: ["fx-skill/gen-out.txt"],
        source: ["fx-skill/gen-src.ts"],
        command: "make gen",
        check: "make gen-check",
      },
      {
        area: "skill",
        outputs: ["fx-skill/idle-out.txt"],
        source: ["fx-skill/idle-src.ts"],
        command: "make idle-gen",
        check: "make idle-gen-check",
      },
    ];

    // Hand-written whole-response expectation for each row (nothing in the
    // printed plan varies from run to run).
    const expectedPlan = (fields: {
      changedFiles: string[];
      seedAreas: string[];
      review?: Array<{ area: string; skills: string[] }>;
      reviewSkills?: string[];
      generated?: typeof skillGenerators;
      profiles: string[];
      localChecks: string[];
      verificationChecks: string[];
    }) => ({
      changedFiles: fields.changedFiles,
      seedAreas: fields.seedAreas,
      areas: fields.seedAreas,
      flags: Object.fromEntries(
        fields.seedAreas.map((area) => [area, true as const]),
      ),
      postDeploy: [],
      review: fields.review ?? [],
      reviewSkills: fields.reviewSkills ?? [],
      linear: { labels: [], flags: [] },
      validation: {
        sourceAreas: fields.seedAreas,
        profiles: fields.profiles,
        localChecks: fields.localChecks,
        verificationChecks: fields.verificationChecks,
        testbox: {
          required: false,
          command: null,
          warmupCommand: null,
          reason: null,
          requiredBy: [],
        },
        repositoryHooksRequired: true,
        githubCiRequired: true,
      },
      generated: fields.generated ?? [],
    });

    const cases = [
      {
        name: "docs only (three distinct paths in unsorted order)",
        input: "fx-docs/note.md\nfx-docs/plan.md\nfx-docs/lifecycle.md\n",
        expected: expectedPlan({
          changedFiles: [
            "fx-docs/lifecycle.md",
            "fx-docs/note.md",
            "fx-docs/plan.md",
          ],
          seedAreas: ["docs"],
          profiles: ["docs"],
          localChecks: ["make quick"],
          verificationChecks: ["make quick-verify"],
        }),
      },
      {
        name: "skill own tests with touched and untouched generators and outside reached test",
        input: "fx-skill/gen-src.ts\n",
        expected: expectedPlan({
          changedFiles: ["fx-skill/gen-src.ts"],
          seedAreas: ["skill"],
          generated: skillGenerators,
          profiles: ["area"],
          localChecks: [
            "make gen",
            "make quick",
            "bun run test ./fx-skill/tests/",
            "bun run test ./fx-outside/uses-skill.test.ts",
          ],
          verificationChecks: [
            "make quick-verify",
            "make gen-check",
            "bun run test ./fx-skill/tests/",
            "bun run test ./fx-outside/uses-skill.test.ts",
          ],
        }),
      },
      {
        name: "no area matches",
        input: "fx-stray.xyz\n",
        expected: expectedPlan({
          changedFiles: ["fx-stray.xyz"],
          seedAreas: [],
          profiles: ["deep"],
          localChecks: ["make all"],
          verificationChecks: ["make all-verify"],
        }),
      },
      {
        name: "covered path with an unmatched companion",
        input: "fx-lib/plain-mod.ts\nfx-stray.xyz\n",
        expected: expectedPlan({
          changedFiles: ["fx-lib/plain-mod.ts", "fx-stray.xyz"],
          seedAreas: ["lib"],
          profiles: ["area", "deep"],
          localChecks: ["make all"],
          verificationChecks: ["make all-verify"],
        }),
      },
      {
        name: "code in an area without own tests",
        input: "fx-uncovered/untested.toml\n",
        expected: expectedPlan({
          changedFiles: ["fx-uncovered/untested.toml"],
          seedAreas: ["uncovered"],
          profiles: ["area", "deep"],
          localChecks: ["make all"],
          verificationChecks: ["make all-verify"],
        }),
      },
      {
        name: "covered path with an untested companion",
        input: "fx-skill/gen-src.ts\nfx-uncovered/untested.toml\n",
        expected: expectedPlan({
          changedFiles: ["fx-skill/gen-src.ts", "fx-uncovered/untested.toml"],
          seedAreas: ["skill", "uncovered"],
          generated: skillGenerators,
          profiles: ["area", "deep"],
          localChecks: ["make gen", "make all"],
          verificationChecks: ["make all-verify", "make gen-check"],
        }),
      },
      {
        name: "first readable configured preload",
        input: "fx-lib/boot-preload.ts\n",
        expected: expectedPlan({
          changedFiles: ["fx-lib/boot-preload.ts"],
          seedAreas: ["lib"],
          profiles: ["area", "deep"],
          localChecks: ["make all"],
          verificationChecks: ["make all-verify"],
        }),
      },
      {
        name: "second readable configured preload",
        input: "fx-lib/second-preload.ts\n",
        expected: expectedPlan({
          changedFiles: ["fx-lib/second-preload.ts"],
          seedAreas: ["lib"],
          profiles: ["area", "deep"],
          localChecks: ["make all"],
          verificationChecks: ["make all-verify"],
        }),
      },
      {
        name: "reached by more tests than a printed plan can name",
        input: "fx-shared/wide-mod.ts\n",
        expected: expectedPlan({
          changedFiles: ["fx-shared/wide-mod.ts"],
          seedAreas: ["shared"],
          profiles: ["area", "deep"],
          localChecks: ["make all"],
          verificationChecks: ["make all-verify"],
        }),
      },
      {
        name: "proof review together with reached tests",
        input: "fx-proof/proof-mod.ts\n",
        expected: expectedPlan({
          changedFiles: ["fx-proof/proof-mod.ts"],
          seedAreas: ["proof"],
          review: [{ area: "proof", skills: ["proof-review"] }],
          reviewSkills: ["proof-review"],
          profiles: ["area"],
          localChecks: [
            "make quick",
            "bun run test ./fx-proof/tests/",
            "bun run test ./fx-outside/uses-proof.test.ts",
          ],
          verificationChecks: [
            "make quick-verify",
            "bun run test ./fx-proof/tests/",
            "bun run test ./fx-outside/uses-proof.test.ts",
          ],
        }),
      },
      {
        name: "test-file suffix requiring proof review",
        input: "fx-lib/example_spec.jsx\n",
        expected: expectedPlan({
          changedFiles: ["fx-lib/example_spec.jsx"],
          seedAreas: ["lib", "proof"],
          review: [{ area: "proof", skills: ["proof-review"] }],
          reviewSkills: ["proof-review"],
          profiles: ["area"],
          localChecks: [
            "make quick",
            "bun run test ./fx-lib/tests/",
            "bun run test ./fx-proof/tests/",
            "bun run test ./fx-lib/example_spec.jsx",
          ],
          verificationChecks: [
            "make quick-verify",
            "bun run test ./fx-lib/tests/",
            "bun run test ./fx-proof/tests/",
            "bun run test ./fx-lib/example_spec.jsx",
          ],
        }),
      },
      {
        name: "fixture lookalike that requires no proof review",
        input: "fx-lib/sample.fixture.ts\n",
        expected: expectedPlan({
          changedFiles: ["fx-lib/sample.fixture.ts"],
          seedAreas: ["lib"],
          profiles: ["area"],
          localChecks: ["make quick", "bun run test ./fx-lib/tests/"],
          verificationChecks: [
            "make quick-verify",
            "bun run test ./fx-lib/tests/",
          ],
        }),
      },
      {
        name: "bare test.ts lookalike that requires no proof review",
        input: "fx-lib/test.ts\n",
        expected: expectedPlan({
          changedFiles: ["fx-lib/test.ts"],
          seedAreas: ["lib"],
          profiles: ["area"],
          localChecks: ["make quick", "bun run test ./fx-lib/tests/"],
          verificationChecks: [
            "make quick-verify",
            "bun run test ./fx-lib/tests/",
          ],
        }),
      },
      {
        name: "CRLF input with exact changedFiles and area profile",
        input: "fx-lib/plain-mod.ts\r\n\r\n",
        expected: expectedPlan({
          changedFiles: ["fx-lib/plain-mod.ts"],
          seedAreas: ["lib"],
          profiles: ["area"],
          localChecks: ["make quick", "bun run test ./fx-lib/tests/"],
          verificationChecks: [
            "make quick-verify",
            "bun run test ./fx-lib/tests/",
          ],
        }),
      },
    ];

    for (const c of cases) {
      const result = run(dir, c.input);
      expectSpawnExit(result, 0);
      expect(result.stderr.toString(), c.name).toBe("");
      expect(result.stdout.byteLength, c.name).toBeLessThan(
        REPO_COMMAND_MAX_OUTPUT_BYTES,
      );
      const out: unknown = JSON.parse(result.stdout.toString());
      expect(matches(VALIDATION_PLAN_SHAPE, out), c.name).toBe(true);
      expect(out, c.name).toEqual(c.expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
    const plan = printed("lib/target.ts\n", dir).validation;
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
    const plan = printed("core/deleted.ts\ncore/deleted.ts\n", dir);
    expect(plan.changedFiles).toEqual(["core/deleted.ts"]);
    expect(plan.seedAreas).toEqual(["core"]);
    expect(plan.areas).toEqual(["app", "core"]);
    expect(plan.reviewSkills).toEqual(["security", "contract"]);
    expect(plan.postDeploy).toHaveLength(1);
    expect(plan.validation.repositoryHooksRequired).toBe(true);
    expect(plan.validation.githubCiRequired).toBe(true);
    const empty = printed("", dir);
    expect(empty.changedFiles).toEqual([]);
    expect(empty.seedAreas).toEqual([]);
    expect(empty.areas).toEqual([]);
    expect(empty.validation.profiles).toEqual([]);
    expect(empty.validation.localChecks).toEqual([]);
    expect(empty.validation.verificationChecks).toEqual([]);
    writeFileSync(path, catalog.replace("reviewRisk: high", "reviewRisk: low"));
    const badRisk = failed(dir, "core/deleted.ts\n");
    expect(badRisk).toContain(".config/change-areas.yaml:");
    expect(badRisk).toContain("reviewRisk");
    writeFileSync(path, catalog.replace("reviewRisk: high", "reviews: []"));
    const unknownKey = failed(dir, "core/deleted.ts\n");
    expect(unknownKey).toContain(".config/change-areas.yaml:");
    expect(unknownKey).toContain("reviews");
    writeFileSync(
      path,
      catalog.replace("impliedBy: [core]", "impliedBy: [missing]"),
    );
    const badGraph = failed(dir, "core/deleted.ts\n");
    expect(badGraph).toContain(".config/change-areas.yaml:");
    expect(badGraph).toContain("missing");
    writeFileSync(
      path,
      catalog.replace(
        "profiles:\n  full: {localChecks: [make check], verificationChecks: [make check]}\n",
        "",
      ),
    );
    const noProfiles = failed(dir, "core/deleted.ts\n");
    expect(noProfiles).toContain("profiles:");
    writeFileSync(path, "areas: [\n");
    const malformed = failed(dir, "core/deleted.ts\n");
    expect(malformed).toContain("unexpected end of the stream");
    rmSync(path);
    const missing = failed(dir, "core/deleted.ts\n");
    expect(missing).toContain(".config/change-areas.yaml");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the test launcher and the reach map discover tests by one grammar", async () => {
  const launcher = await Bun.file(join(root, "scripts/test.ts")).text();
  const own = launcher.match(/^const TEST_FILE = (\/.+\/[a-z]*);$/m)?.[1];
  expect(own).toBe(String(TEST_FILE));
  expect(TEST_SUFFIXES).toContain(".test.ts");
  expect(TEST_SUFFIXES).toContain("_spec.jsx");
  for (const suffix of TEST_SUFFIXES)
    expect(TEST_FILE.test(`design/example${suffix}`), suffix).toBe(true);
});

test("proof obligations match exactly the files the test runner discovers", () => {
  const areas = validCatalog(root);
  const extensions = new Set(
    TEST_SUFFIXES.map((suffix) => suffix.replace(/^[._][a-z]+\./, "")),
  );
  for (const near of ["json", "snap", "md", "d.ts", "lean", "ctsx", "mjsx"])
    extensions.add(near);
  const names = TEST_SUFFIXES.map((suffix) => `design/example${suffix}`);
  for (const kind of ["test", "spec", "tests", "fixture"])
    for (const sep of [".", "_", "-", ""])
      for (const ext of extensions)
        names.push(`design/example${sep}${kind}.${ext}`);
  for (const name of names) {
    const { seedAreas } = resolveAreas([name], areas);
    expect(seedAreas.includes("proof-obligations"), name).toBe(
      TEST_FILE.test(name),
    );
  }
});
