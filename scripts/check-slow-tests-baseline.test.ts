import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { SLOW_TESTS_BASELINE_FILE } from "./test-durations.ts";

const SCRIPT = join(import.meta.dir, "check-slow-tests-baseline.ts");
const roots: string[] = [];

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...withoutLeakyGitEnv(process.env),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0, `git ${args.join(" ")}`);
}

function gitOutput(root: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: withoutLeakyGitEnv(process.env),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0, `git ${args.join(" ")}`);
  return result.stdout.toString().trim();
}

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function initRepo(baselineYaml?: string): string {
  const root = mkdtempSync(join(tmpdir(), "jig-slow-baseline-"));
  roots.push(root);
  git(root, ["init", "-b", "main"]);
  write(root, "tests/a.test.ts", "export {};\n");
  write(root, "tests/b.test.ts", "export {};\n");
  write(root, "tests/c.test.ts", "export {};\n");
  if (baselineYaml !== undefined)
    write(root, SLOW_TESTS_BASELINE_FILE, baselineYaml);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "base"]);
  git(root, ["checkout", "-b", "feature"]);
  return root;
}

function runCheck(
  root: string,
  extraArgs: string[] = ["--base", "main"],
  env: Record<string, string | undefined> = {},
) {
  return Bun.spawnSync([process.execPath, SCRIPT, ...extraArgs, root], {
    env: { ...withoutLeakyGitEnv(process.env), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("check-slow-tests-baseline", () => {
  test("adding an entry to the baseline fails the check", () => {
    const root = initRepo(`version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
  - path: tests/b.test.ts
    issue: "#101"
    reason: "Newly added slow file."
`,
    );
    const result = runCheck(root);
    expectSpawnExit(result, 1, "adding entry must fail");
    expect(result.stderr.toString()).toContain("tests/b.test.ts");
    expect(result.stderr.toString()).toContain("may only shrink");
  });

  test("swapping one entry for a different file also fails the check", () => {
    const root = initRepo(`version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/b.test.ts
    issue: "#101"
    reason: "Swapped in."
`,
    );
    const result = runCheck(root);
    expectSpawnExit(result, 1, "swapping entry must fail");
    expect(result.stderr.toString()).toContain("tests/b.test.ts");
  });

  test("keeping or shrinking the baseline passes", () => {
    const root = initRepo(`version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
  - path: tests/b.test.ts
    issue: "#101"
    reason: "Second slow file."
`);
    expectSpawnExit(runCheck(root), 0, "unchanged baseline passes");

    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`,
    );
    expectSpawnExit(runCheck(root), 0, "shrunk baseline passes");

    write(root, SLOW_TESTS_BASELINE_FILE, "version: 1\nfiles: []\n");
    expectSpawnExit(runCheck(root), 0, "empty baseline passes");
  });

  test("an entry follows its file through a rename on the branch", () => {
    const root = initRepo(`version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`);
    mkdirSync(join(root, "tests/moved"));
    git(root, ["mv", "tests/a.test.ts", "tests/moved/a.test.ts"]);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/moved/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`,
    );
    expectSpawnExit(runCheck(root), 0, "uncommitted move keeps its entry");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "move"]);
    expectSpawnExit(runCheck(root), 0, "committed move keeps its entry");
  });

  test("an entry follows its file through a rename the base made", () => {
    const root = initRepo(`version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`);
    git(root, ["checkout", "main"]);
    mkdirSync(join(root, "tests/moved"));
    git(root, ["mv", "tests/a.test.ts", "tests/moved/a.test.ts"]);
    git(root, ["commit", "-m", "move without the baseline"]);
    git(root, ["checkout", "feature"]);
    git(root, ["merge", "--no-ff", "-m", "merge main", "main"]);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/moved/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`,
    );
    expectSpawnExit(runCheck(root), 0, "the base's move keeps its entry");

    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/moved/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
  - path: tests/b.test.ts
    issue: "#101"
    reason: "Newly added slow file."
`,
    );
    const added = runCheck(root);
    expectSpawnExit(added, 1, "a move does not admit another file");
    expect(added.stderr.toString()).toContain(
      "tests/b.test.ts was added to the slow-tests baseline",
    );
    expect(added.stderr.toString()).not.toContain("tests/moved/a.test.ts was");
  });

  test("an entry follows its file through two renames the base made", () => {
    const root = initRepo(`version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`);
    // Each hop keeps most of the file, but the first and last paths share too
    // little for one rename detection to pair them.
    const lines = (replaced: number[]) =>
      Array.from({ length: 10 }, (_, line) =>
        replaced.includes(line)
          ? `export const changed${line} = ${line};\n`
          : `export const original${line} = ${line};\n`,
      ).join("");
    git(root, ["checkout", "main"]);
    write(root, "tests/a.test.ts", lines([]));
    git(root, ["commit", "-am", "give the file a body"]);
    git(root, ["mv", "tests/a.test.ts", "tests/moved-once.test.ts"]);
    write(root, "tests/moved-once.test.ts", lines([0, 1, 2, 3]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "first move"]);
    git(root, ["mv", "tests/moved-once.test.ts", "tests/moved-twice.test.ts"]);
    write(root, "tests/moved-twice.test.ts", lines([0, 1, 2, 3, 4, 5, 6, 7]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "second move"]);
    git(root, ["checkout", "feature"]);
    git(root, ["merge", "--no-ff", "-m", "merge main", "main"]);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/moved-twice.test.ts
    issue: "#100"
    reason: "Initial slow file."
`,
    );
    expectSpawnExit(
      runCheck(root),
      0,
      "the entry follows both of the base's moves",
    );
  });

  test("a file created at a path an entry passed through does not inherit it", () => {
    const root = initRepo(`version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`);
    const lines = (replaced: number[]) =>
      Array.from({ length: 10 }, (_, line) =>
        replaced.includes(line)
          ? `export const changed${line} = ${line};\n`
          : `export const original${line} = ${line};\n`,
      ).join("");
    git(root, ["checkout", "main"]);
    write(root, "tests/a.test.ts", lines([]));
    git(root, ["commit", "-am", "give the file a body"]);
    git(root, ["mv", "tests/a.test.ts", "tests/moved-once.test.ts"]);
    write(root, "tests/moved-once.test.ts", lines([0, 1, 2, 3]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "first move"]);
    git(root, ["mv", "tests/moved-once.test.ts", "tests/moved-twice.test.ts"]);
    write(root, "tests/moved-twice.test.ts", lines([0, 1, 2, 3, 4, 5, 6, 7]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "second move"]);
    write(root, "tests/moved-once.test.ts", "export const other = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "a different file at the old path"]);
    git(root, ["checkout", "feature"]);
    git(root, ["merge", "--no-ff", "-m", "merge main", "main"]);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/moved-twice.test.ts
    issue: "#100"
    reason: "Initial slow file."
  - path: tests/moved-once.test.ts
    issue: "#101"
    reason: "A different file."
`,
    );
    const result = runCheck(root);
    expectSpawnExit(result, 1, "the intermediate path is not inherited");
    expect(result.stderr.toString()).toContain(
      "tests/moved-once.test.ts was added to the slow-tests baseline",
    );
    expect(result.stderr.toString()).not.toContain(
      "tests/moved-twice.test.ts was",
    );
  });

  test("introducing the baseline when absent on the base branch passes", () => {
    const root = initRepo();
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Bootstrapped slow file."
`,
    );
    const result = runCheck(root);
    expectSpawnExit(result, 0, "bootstrap baseline passes");
    expect(result.stdout.toString()).toContain("introduced on this branch");
  });

  test("a listed file that does not exist fails", () => {
    const root = initRepo(`version: 1
files:
  - path: tests/a.test.ts
    issue: "#100"
    reason: "Will be deleted."
`);
    rmSync(join(root, "tests/a.test.ts"));
    const result = runCheck(root);
    expectSpawnExit(result, 1, "missing file fails");
    expect(result.stderr.toString()).toContain(
      "tests/a.test.ts does not exist",
    );
  });

  test("an unreadable base ref exits 2", () => {
    const root = initRepo("version: 1\nfiles: []\n");
    const result = runCheck(root, ["--base", "nonexistent-ref"]);
    expectSpawnExit(result, 2, "unreadable explicit base");
  });

  test("an untracked, symlinked or non-test entry fails", () => {
    const root = initRepo("version: 1\nfiles: []\n");
    write(root, "tests/untracked.test.ts", "export {};\n");
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/untracked.test.ts
    issue: "#100"
    reason: "Not committed."
`,
    );
    const untracked = runCheck(root);
    expectSpawnExit(untracked, 1, "untracked test file");
    expect(untracked.stderr.toString()).toContain(
      "tests/untracked.test.ts is not tracked by git",
    );

    rmSync(join(root, "tests/b.test.ts"));
    symlinkSync("a.test.ts", join(root, "tests/b.test.ts"));
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/b.test.ts
    issue: "#100"
    reason: "A symlink."
`,
    );
    const linked = runCheck(root);
    expectSpawnExit(linked, 1, "symlinked test file");
    expect(linked.stderr.toString()).toContain("tests/b.test.ts is a symlink");

    write(root, "README.md", "not a test\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "readme"]);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: README.md
    issue: "#100"
    reason: "Not a test."
`,
    );
    const nonTest = runCheck(root);
    expectSpawnExit(nonTest, 1, "non-test file");
    expect(nonTest.stderr.toString()).toContain("README.md is not a test file");
  });

  test("compares against the immutable event base commit", () => {
    const root = initRepo(`version: 1
files: []
`);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/b.test.ts
    issue: "#101"
    reason: "Newly added slow file."
`,
    );
    const base = gitOutput(root, ["rev-parse", "HEAD"]);
    const event = join(root, "event.json");
    writeFileSync(
      event,
      JSON.stringify({ pull_request: { base: { sha: base } } }),
    );
    const pull = runCheck(root, [], {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    });
    expectSpawnExit(pull, 1, "pull request base commit");
    expect(pull.stderr.toString()).toContain("tests/b.test.ts");

    writeFileSync(event, JSON.stringify({ before: base }));
    const push = runCheck(root, [], {
      GITHUB_EVENT_NAME: "push",
      GITHUB_EVENT_PATH: event,
    });
    expectSpawnExit(push, 1, "push pre-push tip");
    expect(push.stderr.toString()).toContain("tests/b.test.ts");

    writeFileSync(event, JSON.stringify({ before: "0".repeat(40) }));
    const initialized = runCheck(root, [], {
      GITHUB_EVENT_NAME: "push",
      GITHUB_EVENT_PATH: event,
    });
    expectSpawnExit(initialized, 0, "initial push is stated");
    expect(initialized.stdout.toString()).toContain("created its branch");
  });

  test("judges a pull request's merge against its base parent, not an older event base", () => {
    const root = initRepo(`version: 1
files: []
`);
    const eventBase = gitOutput(root, ["rev-parse", "main"]);
    write(root, "tests/feature.test.ts", "export {};\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "feature"]);
    const head = gitOutput(root, ["rev-parse", "HEAD"]);
    git(root, ["checkout", "main"]);
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      `version: 1
files:
  - path: tests/b.test.ts
    issue: "#101"
    reason: "Baselined on the base after the event."
`,
    );
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "base gains an entry"]);
    git(root, ["checkout", "--detach", "main"]);
    git(root, ["merge", "--no-ff", "-m", "merge", head]);
    const event = join(root, "event.json");
    writeFileSync(
      event,
      JSON.stringify({
        pull_request: { base: { sha: eventBase }, head: { sha: head } },
      }),
    );
    const merged = runCheck(root, [], {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    });
    expectSpawnExit(
      merged,
      0,
      "the base's own entry is not the pull request's",
    );

    writeFileSync(
      event,
      JSON.stringify({ pull_request: { base: { sha: eventBase } } }),
    );
    const unmatched = runCheck(root, [], {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    });
    expectSpawnExit(unmatched, 1, "without the merge, the event base remains");
  });
});
