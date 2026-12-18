import { afterAll, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";
import { CATALOG, changedFiles, validDocument } from "./change-areas.ts";
import {
  checkGeneratedFiles,
  matchesChangedFiles,
} from "./check-generated-files.ts";
import { BASE_ENV, gateRun, runStages } from "./gates.ts";
import {
  allGeneratedNeeded,
  DOCS_CHECK_NAMES,
  isDocsOnlyChange,
  runsPluginCheck,
  touchesPlugin,
} from "./gates-scope.ts";

const repoRoot = resolve(import.meta.dir, "..");
const tempRoots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const child = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, env: withoutLeakyGitEnv(process.env) },
  );
  expectSpawnExit(child, 0, `git ${args.join(" ")}`);
}

function put(root: string, rel: string, text = "export {};\n"): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** A scratch repo with Jig's real change-area catalog and a clean origin/main. */
function repoFixture(): string {
  const root = tempDir("jig-scope-");
  put(root, ".config/jig.yaml", "gates:\n  dispatch_fast: false\n");
  copyFileSync(join(repoRoot, CATALOG), join(root, CATALOG));
  put(root, "docs/guide.md", "# Guide\n");
  put(root, "packages/hub/src/index.ts", "export const x = 1;\n");
  put(root, "plugin/skills/audit/SKILL.md", "# Audit\n");
  put(root, "tools/packages/example.test.ts", "");
  put(root, "bunfig.toml", "[test]\npreload = []\n");
  git(root, "init", "-q");
  writeFileSync(join(root, ".git", "excludes"), "");
  git(root, "config", "core.excludesFile", join(root, ".git", "excludes"));
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

test("changing a generator's source runs that generator's check, an unrelated change runs neither, and a full run runs all", async () => {
  const root = tempDir("jig-gen-scope-");
  put(root, "src/a.txt", "a\n");
  put(root, "src/b.txt", "b\n");
  put(root, "out/a.out", "a\n");
  put(root, "out/b.out", "b\n");
  put(root, "docs/other.md", "# Other\n");
  const logA = join(root, "ran-a.log");
  const logB = join(root, "ran-b.log");
  put(
    root,
    CATALOG,
    [
      "profiles:",
      "  docs:",
      '    localChecks: ["bun run gates --fast"]',
      '    verificationChecks: ["bun run gates --fast"]',
      "areas:",
      "  docs:",
      '    title: "Docs"',
      "    category: docs",
      '    paths: ["src/**", "out/**", "docs/**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: docs",
      "    generated:",
      '      - outputs: ["out/a.out"]',
      '        source: ["src/a.txt"]',
      "        command: echo regen-a",
      `        check: ${JSON.stringify(`bun -e 'require("node:fs").writeFileSync(${JSON.stringify(logA)}, "ran")'`)}`,
      '      - outputs: ["out/b.out"]',
      '        source: ["src/b.txt"]',
      "        command: echo regen-b",
      `        check: ${JSON.stringify(`bun -e 'require("node:fs").writeFileSync(${JSON.stringify(logB)}, "ran")'`)}`,
      "",
    ].join("\n"),
  );
  git(root, "init", "-q");
  writeFileSync(join(root, ".git", "excludes"), "");
  git(root, "config", "core.excludesFile", join(root, ".git", "excludes"));
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "commit", "--allow-empty", "-qm", "head");

  // The inventory's outputs are literal paths, normalized like the
  // declaration validator normalizes them; glob metacharacters stay literal.
  expect(
    matchesChangedFiles(
      { source: ["src/**"], outputs: ["./out/a.out", "out/[b].out"] },
      ["out/a.out"],
    ),
  ).toBe(true);
  expect(
    matchesChangedFiles(
      { source: ["src/**"], outputs: ["./out/a.out", "out/[b].out"] },
      ["out/b.out"],
    ),
  ).toBe(false);
  expect(
    matchesChangedFiles({ source: ["src/**"], outputs: ["out/[b].out"] }, [
      "out/[b].out",
    ]),
  ).toBe(true);

  // Changing gen-a's source runs only gen-a's check.
  expect(await checkGeneratedFiles(root, { changedFiles: ["src/a.txt"] })).toBe(
    0,
  );
  expect(existsSync(logA)).toBe(true);
  expect(existsSync(logB)).toBe(false);

  // Reset markers; an unrelated change runs neither generator check.
  rmSync(logA);
  expect(
    await checkGeneratedFiles(root, { changedFiles: ["docs/other.md"] }),
  ).toBe(0);
  expect(existsSync(logA)).toBe(false);
  expect(existsSync(logB)).toBe(false);

  // A full run (no changedFiles filter) runs every generator check.
  expect(await checkGeneratedFiles(root)).toBe(0);
  expect(existsSync(logA)).toBe(true);
  expect(existsSync(logB)).toBe(true);

  // The generated stage the gates planner selects passes its filter through
  // for an output-only change: only gen-a's check runs.
  rmSync(logA);
  rmSync(logB);
  put(root, "out/a.out", "changed\n");
  const ciPrEnv = { CI: "true", [BASE_ENV]: "HEAD^1" };
  const outputRun = gateRun(false, "checks", root, ciPrEnv);
  const outputStage = outputRun.stages.find(
    (stage) => stage.name === "bun scripts/check-generated-files.ts",
  );
  expect(outputStage).toBeDefined();
  expect(
    await runStages(outputStage ? [outputStage] : [], root).then((outcomes) =>
      outcomes.map((outcome) => outcome.status),
    ),
  ).toEqual([0]);
  expect(existsSync(logA)).toBe(true);
  expect(existsSync(logB)).toBe(false);

  // `--full` keeps every generator check even when only one output changed.
  rmSync(logA);
  const fullRun = gateRun(false, "checks", root, ciPrEnv, true);
  const fullStage = fullRun.stages.find(
    (stage) => stage.name === "bun scripts/check-generated-files.ts",
  );
  expect(fullStage).toBeDefined();
  expect(
    await runStages(fullStage ? [fullStage] : [], root).then((outcomes) =>
      outcomes.map((outcome) => outcome.status),
    ),
  ).toEqual([0]);
  expect(existsSync(logA)).toBe(true);
  expect(existsSync(logB)).toBe(true);
});

test("a docs-only change skips code scanners and heavy code stages, and adding one code file restores them", () => {
  const root = repoFixture();
  put(root, "docs/guide.md", "# Updated guide\n");
  git(root, "add", "docs/guide.md");
  git(root, "commit", "-qm", "docs change");

  const ciPrEnv = { CI: "true", [BASE_ENV]: "HEAD^1" };
  const docsRun = gateRun(false, "checks", root, ciPrEnv);
  const docsNames = docsRun.stages.map((s) => s.name);

  // Keeps all docs checks (links, tables, glossary, origin refs, voice, context budget, catalog, generated files).
  for (const required of [
    "bun scripts/check-context-budget.ts",
    "bun scripts/check-md-links.ts",
    "bun scripts/check-md-tables.ts",
    "bun scripts/check-glossary-coverage.ts",
    "bun scripts/check-no-tracker-refs.ts",
    "bun scripts/check-voice.ts",
    "bun scripts/change-areas.ts --check",
    "bun scripts/check-generated-files.ts",
  ]) {
    expect(docsNames).toContain(required);
  }
  expect(docsNames.every((name) => DOCS_CHECK_NAMES.has(name))).toBe(true);

  // Skips code scanners, deadcode, audit, quality, build, packages and plugin validator.
  for (const skipped of [
    "bun run --cwd packages/protocol generate",
    "bun run format:check",
    "bun run lint",
    "bun run typecheck",
    "bun scripts/check-tracker-boundary.ts",
    "bun scripts/check-records-registry.ts",
    "bun scripts/check-throws.ts",
    "bun scripts/check-portability.ts",
    "bun scripts/check-nightly-baseline.ts",
    "bun scripts/check-plugin.ts",
    "bun run deadcode",
    "bun run audit",
    "bun run quality",
    "bun run build",
    "bun run packages",
  ]) {
    expect(docsNames).not.toContain(skipped);
  }

  // Adding ONE code file restores all code scanners and heavy code stages,
  // while still omitting the plugin validator because no plugin file changed.
  put(root, "packages/hub/src/index.ts", "export const x = 2;\n");
  git(root, "add", "packages/hub/src/index.ts");
  git(root, "commit", "--amend", "--no-edit", "-q");

  const codeRun = gateRun(false, "checks", root, ciPrEnv);
  const codeNames = codeRun.stages.map((s) => s.name);
  expect(codeNames[0]).toBe("bun run --cwd packages/protocol generate");
  for (const restored of [
    "bun run format:check",
    "bun run lint",
    "bun run typecheck",
    "bun scripts/check-tracker-boundary.ts",
    "bun scripts/check-records-registry.ts",
    "bun scripts/check-throws.ts",
    "bun scripts/check-portability.ts",
    "bun scripts/check-nightly-baseline.ts",
    "bun run deadcode",
    "bun run audit",
    "bun run quality",
    "bun run build",
    "bun run packages",
  ]) {
    expect(codeNames).toContain(restored);
  }
  expect(codeNames).not.toContain("bun scripts/check-plugin.ts");

  // Push to main (no JIG_GATES_BASE) runs every check including check-plugin.
  const pushRun = gateRun(false, "checks", root, {
    CI: "true",
    [BASE_ENV]: "",
  });
  expect(pushRun.stages.map((s) => s.name)).toContain(
    "bun scripts/check-plugin.ts",
  );
});

test("docs-only fails closed on catalog edits, gate scripts, code extensions, unmatched files and empty diffs", () => {
  const doc = validDocument(repoRoot);
  expect(isDocsOnlyChange(["docs/LIFECYCLE.md", "design/plan.md"], doc)).toBe(
    true,
  );
  expect(isDocsOnlyChange(["README.md"], doc)).toBe(true);
  for (const files of [
    [],
    [CATALOG],
    ["scripts/gates.ts"],
    ["docs/LIFECYCLE.md", "scripts/check-md-links.ts"],
    ["docs/LIFECYCLE.md", "packages/hub/src/index.ts"],
    ["design/prototypes/example.ts"],
    ["design/hub-parity/cases/sample.json"],
    [".github/workflows/gates.yml"],
    ["unmatched-stray.txt"],
  ]) {
    expect(isDocsOnlyChange(files, doc)).toBe(false);
  }
});

test("plugin and generated-runner predicates match every relevant input", () => {
  expect(touchesPlugin(["packages/hub/src/index.ts"])).toBe(false);
  expect(touchesPlugin(["tools/packages/check.ts"])).toBe(false);
  expect(touchesPlugin(["docs/LIFECYCLE.md"])).toBe(false);
  for (const file of [
    "plugin/skills/audit/SKILL.md",
    "plugin/.claude-plugin/plugin.json",
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
    "tools/plugin/artifact.ts",
    "scripts/check-plugin.ts",
    "scripts/gates.ts",
    "scripts/gates-runner.ts",
    "scripts/gates-scope.ts",
    "scripts/change-areas.ts",
    "scripts/area-validation.ts",
    "scripts/import-closure.ts",
    "scripts/test-reach.ts",
    CATALOG,
    "lib/markdown-links.ts",
    "package.json",
    "bunfig.toml",
    "mise.toml",
    ".gitattributes",
    ".gitignore",
    ".github/workflows/gates.yml",
  ]) {
    expect(touchesPlugin([file])).toBe(true);
  }
  // A check the scope policy schedules forces only its own check.
  expect(touchesPlugin(["scripts/check-generated-files.ts"])).toBe(false);
  expect(allGeneratedNeeded(["packages/hub/src/index.ts"])).toBe(false);
  expect(allGeneratedNeeded([CATALOG])).toBe(true);
  expect(allGeneratedNeeded(["scripts/check-generated-files.ts"])).toBe(true);
  expect(allGeneratedNeeded(["lib/bounded-shell.ts"])).toBe(true);
  // Reached through lib/bounded-shell.ts, so every check's process runs on it.
  expect(allGeneratedNeeded(["lib/tree-root.ts"])).toBe(true);
  // The scoping policy that selects the generated checks.
  expect(allGeneratedNeeded(["scripts/gates-scope.ts"])).toBe(true);
  expect(allGeneratedNeeded(["scripts/change-areas.ts"])).toBe(true);
  // The routing core: what admits, runs and derives the forcing sets.
  for (const file of [
    "scripts/gates.ts",
    "scripts/gates-runner.ts",
    "scripts/import-closure.ts",
    "scripts/test-reach.ts",
  ])
    expect(allGeneratedNeeded([file])).toBe(true);
  expect(allGeneratedNeeded(["scripts/check-plugin.ts"])).toBe(false);
  expect(
    allGeneratedNeeded([
      "modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts",
    ]),
  ).toBe(true);
  const triad =
    validDocument(repoRoot).areas["module-reference"]?.generated?.[0];
  expect(triad).toBeDefined();
  if (triad)
    expect(
      matchesChangedFiles(triad, [
        "modules/M2-generated-artifact-freshness/reference/triad/check-index-fresh.ts",
      ]),
    ).toBe(true);
});

test("the shared plugin decision agrees with the planned plugin stage for empty diffs, tools and validator inputs", () => {
  const ciPrEnv = { CI: "true", [BASE_ENV]: "HEAD^1" };

  // Empty PR diff: the runner keeps every check, so the download and stage run.
  const empty = repoFixture();
  git(empty, "commit", "--allow-empty", "-qm", "empty");
  expect(
    runsPluginCheck(changedFiles(empty, "HEAD^1"), validDocument(empty)),
  ).toBe(true);
  expect(
    gateRun(false, "checks", empty, ciPrEnv).stages.map((s) => s.name),
  ).toContain("bun scripts/check-plugin.ts");

  // An unrelated tools edit selects the `tools` area but not the plugin check.
  const tools = repoFixture();
  put(tools, "tools/packages/check.ts");
  git(tools, "add", "tools/packages/check.ts");
  git(tools, "commit", "-qm", "tools");
  expect(
    runsPluginCheck(changedFiles(tools, "HEAD^1"), validDocument(tools)),
  ).toBe(false);
  expect(
    gateRun(false, "checks", tools, ciPrEnv).stages.map((s) => s.name),
  ).not.toContain("bun scripts/check-plugin.ts");

  // An unmatched path fails closed to the full check set, so the download
  // decision and the planned plugin stage both run.
  const unmatched = repoFixture();
  put(unmatched, "unmatched-stray.txt", "stray\n");
  git(unmatched, "add", "unmatched-stray.txt");
  git(unmatched, "commit", "-qm", "unmatched");
  expect(
    runsPluginCheck(
      changedFiles(unmatched, "HEAD^1"),
      validDocument(unmatched),
    ),
  ).toBe(true);
  expect(
    gateRun(false, "checks", unmatched, ciPrEnv).stages.map((s) => s.name),
  ).toContain("bun scripts/check-plugin.ts");

  // A validator input (a plugin file, a launch script, or a toolchain file)
  // runs the plugin check.
  for (const [file, text] of [
    ["plugin/skills/audit/SKILL.md", "# Audited\n"],
    ["scripts/gates-runner.ts", "export {};\n"],
    ["bunfig.toml", '[test]\npreload = ["./scripts/common.ts"]\n'],
  ] as const) {
    const root = repoFixture();
    put(root, file, text);
    git(root, "add", file);
    git(root, "commit", "-qm", "validator input");
    expect(
      runsPluginCheck(changedFiles(root, "HEAD^1"), validDocument(root)),
    ).toBe(true);
    expect(
      gateRun(false, "checks", root, ciPrEnv).stages.map((s) => s.name),
    ).toContain("bun scripts/check-plugin.ts");
  }
});

test("gates.yml passes JIG_GATES_BASE on pull requests and clears it on pushes to main", () => {
  const wf = loadYaml(
    readFileSync(join(repoRoot, ".github/workflows/gates.yml"), "utf8"),
  ) as {
    jobs: Record<
      string,
      { steps: Array<{ run?: string; env?: Record<string, string> }> }
    >;
  };
  const step = wf.jobs["gate-set"]?.steps.find(
    (s) => s.run === "bun run gates",
  );
  expect(step?.env?.[BASE_ENV]).toBe(
    `\${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}`,
  );
});
