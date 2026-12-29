import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import type {
  ResolutionJson,
  ValidationPlan,
} from "../plugin/shared/change-areas/emit.ts";
import { VALIDATION_PLAN_SHAPE } from "../plugin/shared/repo-command-shapes.ts";
import { REPO_COMMAND_MAX_OUTPUT_BYTES } from "../plugin/shared/repo-commands.ts";
import { matches } from "../plugin/shared/shapes.ts";
import { dump } from "../plugin/shared/yaml.ts";
import {
  readCatalog,
  resolveAreas,
  validCatalog,
  validDocument,
} from "./change-areas.ts";
import { TEST_FILE } from "./test-reach.ts";
import { validationPlanner } from "./validation-plan.ts";

const root = resolve(import.meta.dir, "..");
const script = join(root, "scripts/validation-plan.ts");

type Printed = Omit<ResolutionJson, "validation"> & {
  validation: ValidationPlan;
};

function run(cwd: string, input: string) {
  return Bun.spawnSync([process.execPath, script], {
    cwd,
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function runAsync(cwd: string, input: string) {
  const proc = Bun.spawn([process.execPath, script], {
    cwd,
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).arrayBuffer(),
  ]);
  return { exitCode, stdout: Buffer.from(out), stderr: Buffer.from(err) };
}

function parsePrinted(
  result: { exitCode: number | null; stdout: Buffer; stderr: Buffer },
  label?: string,
): Printed {
  expectSpawnExit(result, 0, label);
  expect(result.stderr.toString(), label).toBe("");
  expect(result.stdout.byteLength, label).toBeLessThan(
    REPO_COMMAND_MAX_OUTPUT_BYTES,
  );
  const out: unknown = JSON.parse(result.stdout.toString());
  expect(matches(VALIDATION_PLAN_SHAPE, out), label).toBe(true);
  return out as Printed;
}

const printed = (input: string, cwd = root, label?: string): Printed =>
  parsePrinted(run(cwd, input), label);

function failed(cwd: string, input: string): string {
  const result = run(cwd, input);
  expectSpawnExit(result, 2);
  expect(result.stdout.toString()).toBe("");
  const stderr = result.stderr.toString().trim();
  expect(stderr.length).toBeGreaterThan(0);
  return stderr;
}

function gitInitCommit(dir: string): void {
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
}

// Jig's own planner, warmed lazily once for the Jig-tree assertions below;
// every input `main` sent through the real command still runs through the real
// command in the small fixture repository at the end of this file.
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
  expect(plan.areas).toContain("drive-pr");
  expect(plan.reviewSkills).toEqual([]);
  expect(plan.postDeploy).toEqual([]);
  expect(plan.validation.profiles).toContain("deep");
  expect(plan.validation.localChecks).toContain("bun run gates");
  expect(plan.validation.verificationChecks[0]).toBe("bun run gates");
  expect(plan.validation.testbox.required).toBe(false);
  // Real-tree narrowed reach walk with CRLF input, checked byte for byte.
  const walked = "packages/harness/src/skills/explain/sheet.ts\r\n\r\n";
  const walkedRun = run(root, walked);
  const walkedPlan = parsePrinted(walkedRun, "Jig CRLF walk");
  expect(walkedRun.stdout.toString()).toBe(
    `${JSON.stringify(planned(walked))}\n`,
  );
  expect(walkedPlan.changedFiles).toEqual([
    "packages/harness/src/skills/explain/sheet.ts",
  ]);
  expect(walkedPlan.validation.profiles).toEqual(["area"]);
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

test("a change to a shared test preload plans the full gates", () => {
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
  const out = planned("plugin/shared/outbound/budget.ts\n");
  expect(Buffer.byteLength(`${JSON.stringify(out)}\n`)).toBeLessThan(
    REPO_COMMAND_MAX_OUTPUT_BYTES,
  );
  expect(out.validation.localChecks).toEqual(["bun run gates"]);
  expect(out.validation.verificationChecks).toEqual(["bun run gates"]);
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
    gitInitCommit(dir);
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
    expect(empty.areas).toEqual([]);
    expect(empty.validation.localChecks).toEqual([]);
    expect(empty.validation.verificationChecks).toEqual([]);
    for (const [bad, needle] of [
      [catalog.replace("reviewRisk: high", "reviewRisk: low"), "reviewRisk"],
      [catalog.replace("reviewRisk: high", "reviews: []"), "reviews"],
      [catalog.replace("impliedBy: [core]", "impliedBy: [missing]"), "missing"],
      [
        catalog.replace(
          "profiles:\n  full: {localChecks: [make check], verificationChecks: [make check]}\n",
          "",
        ),
        "profiles:",
      ],
      ["areas: [\n", "unexpected end of the stream"],
    ] as const) {
      writeFileSync(path, bad);
      expect(failed(dir, "core/deleted.ts\n"), needle).toContain(needle);
    }
    rmSync(path);
    expect(failed(dir, "core/deleted.ts\n")).toContain(
      ".config/change-areas.yaml",
    );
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

const FORMAL_OWN = "bun run test ./tools/formal/";
const SHARED_OWN = "bun run test ./plugin/shared/__tests__/";
const EXPLAIN_OWN = "bun run test ./tools/packages/harness/explain/";
const PROTO_OWN = "bun run test ./tools/protocol/";
const BUILD_TEST = "bun run test ./tools/packages/build.test.ts";
const P = "proof-obligations";
const F = "formal-proofs";
const S = "plugin-shared";

interface KindSpec {
  seed: string[];
  areas?: string[];
  profiles: string[];
  tests?: string[];
  deep?: true;
  proof?: true;
  gen?: true;
  self?: true;
}

const d = (seed: string[], extra?: Partial<KindSpec>): KindSpec => ({
  seed,
  profiles: ["area", "deep"],
  deep: true,
  ...extra,
});
const p = (seed: string[], extra?: Partial<KindSpec>): KindSpec => ({
  seed,
  profiles: ["area"],
  tests: [FORMAL_OWN],
  proof: true,
  ...extra,
});
const a = (seed: string[], tests: string[], gen?: true): KindSpec => ({
  seed,
  profiles: ["area"],
  tests,
  ...(gen ? { gen } : {}),
});

const KIND_SPECS = {
  config: d(["drive-pr", "toolchain"]),
  docs: { seed: ["docs"], profiles: ["docs"] } as KindSpec,
  "non-proof-docs": { seed: ["docs"], profiles: ["docs"] } as KindSpec,
  skill: a(["explain"], [EXPLAIN_OWN]),
  generator: a([F, S, "protocol"], [FORMAL_OWN, SHARED_OWN, PROTO_OWN], true),
  unmatched: d(["explain"]),
  untested: d(["explain", "plugin"]),
  preload: d([F, "shared-lib"]),
  reached: a([F, S], [FORMAL_OWN, SHARED_OWN, BUILD_TEST]),
  "broad-reach": d([F, S]),
  "proof-formal": p([F, P]),
  "proof-shared": p([F, S, P], { tests: [FORMAL_OWN, SHARED_OWN] }),
  "proof-implied": p([P], { areas: [F, P] }),
  "proof-present-test": p([P], { areas: [F, P], self: true }),
  "proof-docs-present-test": p(["docs", P], {
    areas: ["docs", F, P],
    profiles: ["docs", "area"],
    self: true,
  }),
  "proof-config": d([P, "toolchain"], {
    areas: [F, P, "toolchain"],
    proof: true,
  }),
  "proof-docs": p(["docs", F, P], { profiles: ["docs", "area"] }),
  "proof-absent-test": p(["docs", P], {
    areas: ["docs", F, P],
    profiles: ["docs", "area"],
  }),
} satisfies Record<string, KindSpec>;

type MainInputKind = keyof typeof KIND_SPECS;
type MainRealInput = readonly [readonly string[], MainInputKind];

/**
 * Every real-command input sent against Jig's checkout on `main`, with its
 * answer kind. Each row runs through `bun scripts/validation-plan.ts` in a
 * small fixture repository matching `main`'s on-disk presence with Jig's own
 * proof rules copied from `.config/change-areas.yaml`.
 */
const MAIN_REAL_INPUTS: readonly MainRealInput[] = [
  [
    [".config/jig.yaml", "packages/harness/src/skills/drive-pr/drive.ts"],
    "config",
  ],
  [["changes/a-note.md", "docs/LIFECYCLE.md", "design/plan.md"], "docs"],
  [["packages/harness/src/skills/explain/sheet.ts"], "skill"],
  [["plugin/shared/repo-commands.ts"], "generator"],
  [
    ["packages/harness/src/skills/explain/sheet.ts", "stray-file.xyz"],
    "unmatched",
  ],
  [
    ["packages/harness/src/skills/explain/sheet.ts", "plugin/gc/bunfig.toml"],
    "untested",
  ],
  [["lib/test-tmpdir-bun-preload.ts"], "preload"],
  [["lib/test-reap-children-bun-preload.ts"], "preload"],
  [["plugin/shared/evidence-record.ts"], "reached"],
  [["plugin/shared/outbound/budget.ts"], "broad-reach"],
  [["formal/JigFormal/Obligation.lean"], "proof-formal"],
  [["formal/JigFormal/Obligations.lean"], "proof-formal"],
  [["formal/JigFormal/DrivePr/LeaseFencing.lean"], "proof-formal"],
  [["formal/Main.lean"], "proof-formal"],
  [["plugin/shared/liveness.ts"], "proof-shared"],
  [["plugin/shared/__tests__/liveness.test.ts"], "proof-shared"],
  [["scripts/validation-plan.test.ts"], "proof-present-test"],
  [
    ["design/prototypes/relay-dashboard/src/model.test.tsx"],
    "proof-docs-present-test",
  ],
  [["tools/formal/drive-pr-lease-conformance.test.ts"], "proof-formal"],
  [[".github/workflows/gates.yml"], "proof-formal"],
  [["formal/lean-toolchain"], "proof-formal"],
  [["formal/lean-toolchain.sha256"], "proof-formal"],
  [[".claude/skills/proof-review/SKILL.md"], "proof-implied"],
  [[".config/change-areas.yaml"], "proof-config"],
  [["formal/AGENTS.md"], "proof-formal"],
  [["formal/README.md"], "proof-formal"],
  [["formal/lakefile.toml"], "proof-formal"],
  [["design/hub-verification.md"], "proof-docs"],
  // Every form the test runner discovers, read from its own grammar.
  ...TEST_SUFFIXES.map(
    (s): MainRealInput => [[`design/example${s}`], "proof-absent-test"],
  ),
  [["design/example.fixture.ts"], "non-proof-docs"],
  [["design/test.ts"], "non-proof-docs"],
];

for (const [[file]] of MAIN_REAL_INPUTS.filter(([, k]) =>
  k.startsWith("proof-"),
)) {
  test(`proof review is required for ${file} alone`, () => {
    const plan = planned(`${file}\n`);
    expect(plan.areas).toContain("proof-obligations");
    expect(plan.reviewSkills).toContain("proof-review");
    // The Lean-equipped formal proofs job runs for the formal-proofs area.
    expect(plan.areas).toContain("formal-proofs");
  });
}

for (const [[file]] of MAIN_REAL_INPUTS.filter(
  ([, k]) => k === "non-proof-docs",
)) {
  test(`proof review is not required for ${file} alone`, () => {
    const plan = planned(`${file}\n`);
    expect(plan.areas).not.toContain("proof-obligations");
    expect(plan.reviewSkills ?? []).not.toContain("proof-review");
  });
}

const ABSENT_ON_MAIN = new Set<string>([
  "changes/a-note.md",
  "packages/harness/src/skills/explain/sheet.ts",
  "stray-file.xyz",
  "plugin/gc/bunfig.toml",
  "design/example.fixture.ts",
  "design/test.ts",
  ...TEST_SUFFIXES.map((s) => `design/example${s}`),
]);

const PROTOCOL_GENERATORS: ResolutionJson["generated"] = [
  {
    area: "protocol",
    outputs: ["plugin/protocol/repo-commands.md"],
    source: ["plugin/shared/repo-commands.ts"],
    command: "make gen",
    check: "make gen-check",
  },
  {
    area: "protocol",
    outputs: ["plugin/protocol/idle.md"],
    source: ["plugin/shared/idle.ts"],
    command: "make idle-gen",
    check: "make idle-gen-check",
  },
];

const FIXTURE_CATALOG_HEAD = `profiles:
  docs: {localChecks: [make quick], verificationChecks: [make quick-verify]}
  area: {localChecks: [make quick], verificationChecks: [make quick-verify]}
  deep: {localChecks: [make all], verificationChecks: [make all-verify]}
areas:
  docs: {title: Docs, category: docs, workspace: [], impliedBy: [], deployTier: none, paths: ['changes/**', 'docs/**', 'design/**'], validation: {profile: docs}}
  drive-pr: {title: Drive, category: skill, workspace: [], impliedBy: [], deployTier: none, paths: ['packages/harness/src/skills/drive-pr/**'], validation: {profile: area, ownTests: 'bun run test ./tools/packages/harness/drive-pr/'}}
  explain: {title: Explain, category: skill, workspace: [], impliedBy: [], deployTier: none, paths: ['packages/harness/src/skills/explain/**'], validation: {profile: area, ownTests: 'bun run test ./tools/packages/harness/explain/'}}
  plugin: {title: Plugin, category: tooling, workspace: [], impliedBy: [], deployTier: none, paths: ['plugin/gc/**'], validation: {profile: area}}
  plugin-shared: {title: Shared, category: library, workspace: [], impliedBy: [], deployTier: none, paths: ['plugin/shared/**'], validation: {profile: area, ownTests: 'bun run test ./plugin/shared/__tests__/'}}
  protocol:
    title: Protocol
    category: tooling
    workspace: []
    impliedBy: []
    deployTier: none
    paths: ['plugin/protocol/**']
    validation: {profile: area, ownTests: 'bun run test ./tools/protocol/'}
    generated:
      - {outputs: ['plugin/protocol/repo-commands.md'], source: ['plugin/shared/repo-commands.ts'], command: make gen, check: make gen-check}
      - {outputs: ['plugin/protocol/idle.md'], source: ['plugin/shared/idle.ts'], command: make idle-gen, check: make idle-gen-check}
  shared-lib: {title: Lib, category: library, workspace: [], impliedBy: [], deployTier: none, paths: ['lib/**', 'bunfig.toml'], validation: {profile: area, ownTests: 'bun run test ./lib/'}}
  toolchain: {title: Toolchain, category: infra, workspace: [], impliedBy: [], deployTier: none, paths: ['.config/**'], validation: {profile: deep}}
`;

function createFixtureRepo(withBroadReach: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-cli-plan-"));
  const write = (rel: string, content: string) => {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  // Proof rules copied directly from Jig's own catalog so they cannot drift.
  const jig = validDocument(root);
  const proofYaml = dump({ [P]: jig.areas[P], [F]: jig.areas[F] })
    .split("\n")
    .map((line) => (line ? `  ${line}` : ""))
    .join("\n");
  write(".config/change-areas.yaml", `${FIXTURE_CATALOG_HEAD}${proofYaml}`);
  write(
    "bunfig.toml",
    '[test]\npreload = ["./lib/test-tmpdir-bun-preload.ts", "./lib/test-reap-children-bun-preload.ts"]\n',
  );
  for (const file of new Set(MAIN_REAL_INPUTS.flatMap(([files]) => files)))
    if (!ABSENT_ON_MAIN.has(file) && file !== ".config/change-areas.yaml")
      write(file, /\.[cm]?[jt]sx?$/.test(file) ? "export {};\n" : "# stub\n");
  write(
    "tools/packages/build.test.ts",
    'import "../../plugin/shared/evidence-record.ts";\n',
  );
  if (withBroadReach) {
    const longDir = `m/${"a".repeat(65)}/${"b".repeat(65)}`;
    const count =
      Math.ceil(
        REPO_COMMAND_MAX_OUTPUT_BYTES /
          (2 * `./${longDir}/r000.test.ts `.length),
      ) + 5;
    for (let i = 0; i < count; i++)
      write(
        `${longDir}/r${String(i).padStart(3, "0")}.test.ts`,
        'import "../../../plugin/shared/outbound/budget.ts";\n',
      );
  }
  gitInitCommit(dir);
  return dir;
}

function checksFor(s: KindSpec, tests: string[]) {
  if (s.deep)
    return {
      localChecks: ["make all"],
      verificationChecks: ["make all-verify"],
    };
  const gen = s.gen ? ["make gen"] : [];
  const genCheck = s.gen ? ["make gen-check"] : [];
  return {
    localChecks: [...gen, "make quick", ...tests],
    verificationChecks: ["make quick-verify", ...genCheck, ...tests],
  };
}

function expectedFor([files, kind]: MainRealInput): Printed {
  const s = KIND_SPECS[kind];
  const areas = s.areas ?? s.seed;
  const tests = [
    ...(s.tests ?? []),
    ...(s.self ? [`bun run test ./${files[0]}`] : []),
  ];
  const review = s.proof ? [{ area: P, skills: ["proof-review"] }] : [];
  return {
    changedFiles: [...files].sort(),
    seedAreas: s.seed,
    areas,
    flags: Object.fromEntries(areas.map((x) => [x, true as const])),
    postDeploy: [],
    review,
    reviewSkills: s.proof ? ["proof-review"] : [],
    linear: { labels: [], flags: [] },
    validation: {
      sourceAreas: s.seed,
      profiles: s.profiles,
      ...checksFor(s, tests),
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
    generated: s.gen ? PROTOCOL_GENERATORS : [],
  };
}

async function assertRealInputs(
  dir: string,
  entries: readonly MainRealInput[],
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, entries.length) }, async () => {
      while (next < entries.length) {
        const entry = entries[next++] as MainRealInput;
        const label = `${entry[1]}: ${entry[0].join(" + ")}`;
        expect(
          parsePrinted(await runAsync(dir, `${entry[0].join("\n")}\n`), label),
          label,
        ).toEqual(expectedFor(entry));
      }
    }),
  );
}

describe("every main CLI input runs through the real command in a small fixture repository", () => {
  let fixtureDir = "";
  beforeAll(() => {
    fixtureDir = createFixtureRepo(false);
  });
  afterAll(() => {
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  });

  const absent = MAIN_REAL_INPUTS.filter(([, k]) => k === "proof-absent-test");
  const half = Math.ceil(absent.length / 2);
  const groups: ReadonlyArray<readonly [string, readonly MainRealInput[]]> = [
    [
      "docs, config, skill, generator, fallbacks, preloads and reached tests",
      MAIN_REAL_INPUTS.filter(
        ([, k]) =>
          k !== "broad-reach" &&
          !k.startsWith("proof-") &&
          k !== "non-proof-docs",
      ),
    ],
    [
      "named proof-review paths present on disk",
      MAIN_REAL_INPUTS.filter(
        ([, k]) => k.startsWith("proof-") && k !== "proof-absent-test",
      ),
    ],
    [
      "absent test-suffix proof-review paths (.test and .spec)",
      absent.slice(0, half),
    ],
    [
      "absent test-suffix proof-review paths (_test and _spec) and non-proof lookalikes",
      [
        ...absent.slice(half),
        ...MAIN_REAL_INPUTS.filter(([, k]) => k === "non-proof-docs"),
      ],
    ],
  ];

  for (const [name, entries] of groups)
    test(name, () => assertRealInputs(fixtureDir, entries));

  test("broad reach falls back to full gates within the printed output budget", async () => {
    const broadDir = createFixtureRepo(true);
    try {
      await assertRealInputs(
        broadDir,
        MAIN_REAL_INPUTS.filter(([, k]) => k === "broad-reach"),
      );
    } finally {
      rmSync(broadDir, { recursive: true, force: true });
    }
  });
});
