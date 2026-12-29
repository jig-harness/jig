import { beforeAll, expect, test } from "bun:test";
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
  reviewSkills?: string[];
  postDeploy?: unknown[];
  generated?: Array<{ area: string; command: string; check: string }>;
  validation: {
    profiles: string[];
    localChecks: string[];
    verificationChecks: string[];
    testbox: { required: boolean };
    repositoryHooksRequired: boolean;
    githubCiRequired: boolean;
  };
}

/** What the command prints for the changed paths in `input`, with exit 0 and empty stderr. */
function printed(input: string, cwd = root): Printed {
  const result = run(cwd, input);
  expectSpawnExit(result, 0);
  expect(result.stderr.toString()).toBe("");
  return JSON.parse(result.stdout.toString());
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

// The command's own planner, warmed once and asked in this process for input
// variants on Jig's checkout so each test does not re-parse the repository in
// a fresh child process. Every command outcome — exit 0 with deep, narrowed
// reach, proof-review, dangling preload symlink, and empty stdin outputs, plus
// every exit-2 catalog error — still runs through the real command (`run` /
// `printed` / `failed`), and the first test checks byte-for-byte stdout parity
// between both.
let planner: ReturnType<typeof validationPlanner> | undefined;
function planned(input: string): Printed {
  planner ??= validationPlanner(root);
  return JSON.parse(JSON.stringify(planner(input)));
}

beforeAll(() => {
  // Warm the catalog, tracked file list, and parsed file cache once so no
  // individual test pays the cold repository parse alongside its assertions.
  planned("changes/a-note.md\n");
});

/** Jig's plan for `files`, as drive-pr, review and fix-ci read it. */
const jigPlan = (...files: string[]) =>
  planned(`${files.join("\n")}\n`).validation;

const runsTests = (checks: string[]) =>
  checks.some((c) => c === "bun run gates" || c.startsWith("bun run test"));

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
  // configured command and matches `planned` byte for byte on stdout.
  const walked = "packages/harness/src/skills/explain/sheet.ts\r\n\r\n";
  const walkedRun = run(root, walked);
  expectSpawnExit(walkedRun, 0);
  expect(walkedRun.stderr.toString()).toBe("");
  expect(walkedRun.stdout.toString()).toBe(
    `${JSON.stringify(planned(walked))}\n`,
  );
  // So does one that asks for a proof review (a deep-profile file avoids a
  // second cold reach walk in a child process while still exercising the real
  // command's proof-review output).
  const proofCli = ".config/change-areas.yaml\n";
  const provedCli = printed(proofCli);
  expect(provedCli.areas).toContain("proof-obligations");
  expect(provedCli.areas).toContain("formal-proofs");
  expect(provedCli.reviewSkills).toContain("proof-review");
  expect(planned(proofCli)).toEqual(provedCli);
  const proved = planned("formal/lakefile.toml\n");
  expect(proved.areas).toContain("proof-obligations");
  expect(proved.areas).toContain("formal-proofs");
  expect(proved.reviewSkills).toContain("proof-review");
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
  // named twice, they would outgrow what a plan reader accepts. The first test
  // proves stdout is `${JSON.stringify(out)}\n`.
  const out = planned("plugin/shared/outbound/budget.ts\n");
  expect(Buffer.byteLength(`${JSON.stringify(out)}\n`)).toBeLessThan(
    REPO_COMMAND_MAX_OUTPUT_BYTES,
  );
  const plan = out.validation;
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
    rmSync(path);
    const missing = failed(dir, "core/deleted.ts\n");
    expect(missing).toContain(".config/change-areas.yaml");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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
