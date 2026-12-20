import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { diffLines } from "../../../../packages/harness/src/shared/review-lenses/diff-lines.ts";
import {
  boundEffectiveDiff,
  DEFAULT_EXCLUDED_DIFF_PATTERNS,
  isExcludedDiffPath,
} from "../../../../packages/harness/src/skills/review/effective-diff.ts";
import {
  cleanupFixtures,
  fixture,
  git,
  review,
  roots,
  setup,
  type SetupState,
} from "./review-fixture.ts";

setDefaultTimeout(60000);
afterEach(cleanupFixtures);

/** A shell word git's `sh -c` runs: the program and its script, each quoted. */
function command(script: string): string {
  return `"${process.execPath}" "${script}"`;
}

function helperScripts(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "review-diff-tools-"));
  roots.push(dir);
  const scripts = {
    // A clean filter that drops every line naming "hidden".
    strip:
      'const t=await Bun.stdin.text();process.stdout.write(t.split("\\n").filter(l=>!l.includes("hidden")).join("\\n"));',
    // An external diff and a textconv driver that each claim nothing changed.
    external: "",
    textconv: 'process.stdout.write("same\\n");',
  };
  const paths: Record<string, string> = {};
  for (const [name, source] of Object.entries(scripts)) {
    paths[name] = join(dir, `${name}.ts`);
    writeFileSync(paths[name], source);
  }
  return paths;
}

/**
 * A base with a submodule and a textconv attribute, and a change that edits
 * a file its own attributes file runs through a clean filter, edits the
 * textconv file, moves the submodule and adds an untracked file.
 */
function changedRepository(): string {
  const root = fixture();
  const sub = mkdtempSync(join(tmpdir(), "review sub "));
  roots.push(sub);
  git(sub, "init", "-b", "main");
  writeFileSync(join(sub, "inner.txt"), "inner\n");
  git(sub, "add", ".");
  git(sub, "commit", "-m", "sub base");
  git(root, "checkout", "main");
  git(root, "submodule", "add", sub, "sub");
  writeFileSync(join(root, ".gitattributes"), "*.txt diff=hide\n");
  writeFileSync(join(root, "notes.txt"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "submodule and textconv");
  git(root, "checkout", "-B", "change", "main");
  writeFileSync(join(root, "kept.ts"), "base\nconst x = 1; // hidden\n");
  writeFileSync(
    join(root, ".gitattributes"),
    "*.txt diff=hide\nkept.ts filter=strip\nnew.ts filter=strip\n",
  );
  writeFileSync(join(root, "notes.txt"), "base\nchanged\n");
  writeFileSync(join(root, "new.ts"), "shown\nalso hidden\n");
  writeFileSync(join(root, "sub/inner.txt"), "moved\n");
  git(join(root, "sub"), "commit", "-am", "move");
  return root;
}

function callerSettings(root: string): void {
  const tools = helperScripts();
  git(root, "config", "diff.ignoreSubmodules", "all");
  git(root, "config", "diff.submodule", "diff");
  git(root, "config", "diff.relative", "true");
  git(root, "config", "diff.noprefix", "true");
  git(root, "config", "diff.external", command(tools.external ?? ""));
  git(root, "config", "diff.hide.textconv", command(tools.textconv ?? ""));
  git(root, "config", "filter.strip.clean", command(tools.strip ?? ""));
}

function read(state: SetupState) {
  return {
    files: readFileSync(state.files, "utf8").split("\0").filter(Boolean),
    diff: readFileSync(state.diff, "utf8"),
  };
}

test("the caller's diff settings and a change-declared attribute cannot hide an edit", () => {
  const root = changedRepository();
  const plain = read(setup(root));
  callerSettings(root);
  const pinned = read(setup(root));
  expect(pinned).toEqual(plain);
  expect(pinned.files).toEqual([
    ".gitattributes",
    "kept.ts",
    "new.ts",
    "notes.txt",
    "sub",
  ]);
  expect(pinned.diff).toContain("+++ b/kept.ts\n");
  expect(pinned.diff).toContain("+const x = 1; // hidden\n");
  expect(pinned.diff).toContain("+++ b/new.ts\n");
  expect(pinned.diff).toContain("+also hidden\n");
  expect(pinned.diff).toContain("+++ b/notes.txt\n");
  expect(pinned.diff).toContain("+changed\n");
  expect(pinned.diff).toContain("+++ b/sub\n");
  expect(pinned.diff).toMatch(/\n\+Subproject commit [0-9a-f]{40}\n/);
  expect(pinned.diff).not.toContain("inner.txt");
});

test("explicit files are each diffed against nothing, and a named path that does not exist stops setup", () => {
  const root = fixture();
  const state = setup(root, "kept.ts");
  expect(read(state).diff).toContain(
    "--- /dev/null\n+++ b/kept.ts\n@@ -0,0 +1 @@\n+base\n",
  );
  const missing = review(root, ["setup", "--files", "absent.ts"]);
  expectSpawnExit(missing, 1);
  expect(missing.stderr).toContain("absent.ts");
  expect(missing.stderr).toContain("does not exist");
});

test("setup stops on a git older than 2.41 and names the requirement", () => {
  const root = fixture();
  const bin = mkdtempSync(join(tmpdir(), "review-old-git-"));
  roots.push(bin);
  writeFakeProgram(
    join(bin, "git"),
    '#!/usr/bin/env bun\nif (process.argv[2] === "--version") console.log("git version 2.40.1");\nelse process.exitCode = 3;\n',
  );
  const result = review(root, ["setup"], {
    ...process.env,
    PATH: [bin, process.env.PATH ?? ""].join(delimiter),
  });
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain("git 2.41 or later");
  expect(result.stderr).toContain("2.40");
  expect(result.stdout).toBe("");
});

test("excludes lockfiles and generated artifacts with a stat summary while keeping them in effective-files", () => {
  const root = fixture();
  writeFileSync(join(root, "bun.lock"), "lock line\n".repeat(120));
  writeFileSync(join(root, "kept.ts"), "base\nexport const ok = 1;\n");
  const state = setup(root);
  const { files, diff } = read(state);
  expect(files).toContain("bun.lock");
  expect(files).toContain("kept.ts");
  expect(diff).toContain("+++ b/kept.ts\n");
  expect(diff).not.toContain("+++ b/bun.lock\n");
  expect(diff).toContain(
    "# Effective diff summary: omitted 1 file(s) (1 excluded, 0 size-capped)",
  );
  expect(diff).toContain(
    "# - bun.lock (excluded: lockfile/generated, +120/-0)",
  );
  // diffLines() still parses the kept patches cleanly alongside the summary footer.
  const parsed = diffLines(diff, new Set(files));
  expect(parsed.get("kept.ts")?.added.map((l) => l.text)).toContain(
    "export const ok = 1;",
  );
  expect(parsed.has("bun.lock")).toBe(false);
  // The complete diff beside it holds the excluded path too: the lens selector
  // reads its line evidence from there, so a lens triggered by a changed line
  // in a lockfile still runs.
  const complete = diffLines(
    readFileSync(state.fullDiff, "utf8"),
    new Set(files),
  );
  expect(complete.get("bun.lock")?.added).toHaveLength(120);
  expect(complete.get("kept.ts")?.added.map((l) => l.text)).toContain(
    "export const ok = 1;",
  );
});

test("boundEffectiveDiff applies deterministic size cap at file boundaries and preserves parseable diff", () => {
  const smallPatch = [
    "diff --git a/small.ts b/small.ts",
    "--- a/small.ts",
    "+++ b/small.ts",
    "@@ -0,0 +1,1 @@",
    "+const a = 1;",
    "",
  ].join("\n");
  const hugePatch = [
    "diff --git a/huge.ts b/huge.ts",
    "--- a/huge.ts",
    "+++ b/huge.ts",
    "@@ -0,0 +1,100 @@",
    ...Array.from(
      { length: 100 },
      (_, i) => `+export const v${i} = "${"x".repeat(40)}";`,
    ),
    "",
  ].join("\n");

  const bounded = boundEffectiveDiff(`${smallPatch}${hugePatch}`, [], 400);
  expect(bounded).toContain("+++ b/small.ts\n");
  expect(bounded).not.toContain("+++ b/huge.ts\n");
  expect(bounded).toContain(
    "# Effective diff summary: omitted 1 file(s) (0 excluded, 1 size-capped)",
  );
  expect(bounded).toContain(
    "# - huge.ts (omitted: exceeds 400-byte diff cap, +100/-0",
  );

  const parsed = diffLines(bounded, new Set(["small.ts", "huge.ts"]));
  expect(parsed.get("small.ts")?.added).toHaveLength(1);
  expect(parsed.has("huge.ts")).toBe(false);
  expect(
    isExcludedDiffPath("website/bun.lock", DEFAULT_EXCLUDED_DIFF_PATTERNS),
  ).toBe(true);
  expect(
    isExcludedDiffPath(
      "plugin/shared/vendor/js-yaml.mjs",
      DEFAULT_EXCLUDED_DIFF_PATTERNS,
    ),
  ).toBe(true);
  expect(
    isExcludedDiffPath("src/index.ts", DEFAULT_EXCLUDED_DIFF_PATTERNS),
  ).toBe(false);
});

test("the cap counts UTF-8 bytes, so a multibyte patch cannot slip under it", () => {
  const small = [
    "diff --git a/small.ts b/small.ts",
    "--- a/small.ts",
    "+++ b/small.ts",
    "@@ -0,0 +1,1 @@",
    "+const a = 1;",
    "",
  ].join("\n");
  // Fewer characters than the remaining budget, more bytes: Git's patch is
  // measured in bytes, as the operator advertises.
  const multibyte = [
    "diff --git a/wide.ts b/wide.ts",
    "--- a/wide.ts",
    "+++ b/wide.ts",
    "@@ -0,0 +1,1 @@",
    `+${"漢".repeat(40)}`,
    "",
  ].join("\n");
  const smallBytes = Buffer.byteLength(small, "utf8");
  const remaining = 167;
  const cap = smallBytes + remaining;
  // Its characters fit the budget; its bytes do not. A character count would
  // have kept it.
  expect(multibyte.length).toBeLessThan(remaining);
  expect(Buffer.byteLength(multibyte, "utf8")).toBeGreaterThan(remaining);

  const bounded = boundEffectiveDiff(`${small}${multibyte}`, [], cap);
  expect(bounded).toContain("+++ b/small.ts\n");
  expect(bounded).not.toContain("+++ b/wide.ts\n");
  expect(bounded).toContain(`omitted: exceeds ${cap}-byte diff cap`);
  const parsed = diffLines(bounded, new Set(["small.ts", "wide.ts"]));
  expect(parsed.has("wide.ts")).toBe(false);
});

test("a base catalog's generated output is excluded by exact identity, not by its basename", () => {
  const root = fixture();
  git(root, "checkout", "main");
  mkdirSync(join(root, "docs"));
  mkdirSync(join(root, "src"));
  writeFileSync(
    join(root, ".config/jig.yaml"),
    [
      "repository:",
      "  base_branch: main",
      "drive:",
      "  change_areas_catalog: .config/change-areas.yaml",
    ].join("\n"),
  );
  writeFileSync(
    join(root, ".config/change-areas.yaml"),
    [
      "version: 1",
      "areas:",
      "  docs:",
      '    title: "Docs"',
      "    category: docs",
      '    paths: ["docs/**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    generated:",
      '      - outputs: ["docs/generated.json"]',
      '        source: ["docs/source.md"]',
      '        command: "true"',
      '        check: "true"',
    ].join("\n"),
  );
  writeFileSync(join(root, "docs/generated.json"), "base\n");
  writeFileSync(join(root, "src/generated.json"), "base\n");
  git(root, "add", ".");
  git(
    root,
    "commit",
    "-m",
    "a base catalog that declares one generated output",
  );
  git(root, "checkout", "-B", "change", "main");

  writeFileSync(join(root, "docs/generated.json"), "changed\n");
  writeFileSync(join(root, "src/generated.json"), "changed\n");
  const { files, diff } = read(setup(root));
  expect(files).toContain("docs/generated.json");
  expect(diff).toContain("+++ b/src/generated.json\n");
  expect(diff).not.toContain("+++ b/docs/generated.json\n");
  expect(diff).toContain(
    "# - docs/generated.json (excluded: lockfile/generated, +1/-1)",
  );
});
