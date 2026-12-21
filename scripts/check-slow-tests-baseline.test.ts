import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { unshimmedGit } from "../lib/test-helpers/unshimmed-git.ts";
import { exceptOnWindows } from "../lib/test-helpers/windows-skip.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { BASE_ENV, renamesSince } from "./check-slow-tests-baseline.ts";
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

function initRepo(
  baselineYaml?: string,
  extraFiles: Record<string, string> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "jig-slow-baseline-"));
  roots.push(root);
  git(root, ["init", "-b", "main"]);
  // Distinct contents keep git's rename detection unambiguous.
  write(root, "tests/a.test.ts", "export const a = 1;\n");
  write(root, "tests/b.test.ts", "export const b = 2;\n");
  write(root, "tests/c.test.ts", "export const c = 3;\n");
  for (const [rel, content] of Object.entries(extraFiles))
    write(root, rel, content);
  if (baselineYaml !== undefined)
    write(root, SLOW_TESTS_BASELINE_FILE, baselineYaml);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "base"]);
  git(root, ["checkout", "-b", "feature"]);
  return root;
}

/**
 * The test process's environment without the enclosing repository's CI
 * comparison settings. Each test supplies the settings for its fixture.
 */
function withoutComparisonEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const {
    GITHUB_BASE_REF: _baseRef,
    GITHUB_EVENT_NAME: _name,
    GITHUB_EVENT_PATH: _path,
    [BASE_ENV]: _base,
    ...rest
  } = env;
  return rest;
}

function runCheck(
  root: string,
  extraArgs: string[] = ["--base", "main"],
  env: Record<string, string | undefined> = {},
  parentEnv = process.env,
) {
  return Bun.spawnSync([process.execPath, SCRIPT, ...extraArgs, root], {
    env: { ...withoutComparisonEnv(withoutLeakyGitEnv(parentEnv)), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

// On main, a file gets a body and moves twice. Each hop keeps most of the file,
// but the first and last paths share too little for one rename detection to
// pair them.
function renameTwiceOnMain(root: string): void {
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
    renameTwiceOnMain(root);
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
    renameTwiceOnMain(root);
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

    exceptOnWindows(
      "creating a file symlink may require elevated privileges on Windows",
      () => {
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
        expect(linked.stderr.toString()).toContain(
          "tests/b.test.ts is a symlink",
        );
      },
    );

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

  test("an unreadable HEAD on a pull request event exits 2", () => {
    const root = initRepo("version: 1\nfiles: []\n");
    const eventBase = gitOutput(root, ["rev-parse", "main"]);
    const event = join(root, "event.json");
    writeFileSync(
      event,
      JSON.stringify({
        pull_request: { base: { sha: eventBase }, head: { sha: eventBase } },
      }),
    );
    git(root, ["checkout", "--orphan", "unborn"]);
    const result = runCheck(root, [], {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    });
    expectSpawnExit(result, 2);
    expect(result.stderr.toString()).toContain("could not read HEAD's parents");
  });

  test.skipIf(process.platform === "win32")(
    "a git command stopped by a signal is reported by that signal",
    () => {
      const root = initRepo("version: 1\nfiles: []\n");
      const head = gitOutput(root, ["rev-parse", "HEAD"]);
      const event = join(root, "event.json");
      writeFileSync(
        event,
        JSON.stringify({
          pull_request: { base: { sha: head }, head: { sha: head } },
        }),
      );
      const bin = join(root, "bin");
      write(
        bin,
        "git",
        `#!/bin/sh\n[ "$1" = rev-list ] && kill -KILL $$\nexec ${JSON.stringify(unshimmedGit())} "$@"\n`,
      );
      chmodSync(join(bin, "git"), 0o755);
      const result = runCheck(root, [], {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: event,
        PATH: `${bin}:${process.env.PATH}`,
      });
      expectSpawnExit(result, 2);
      expect(result.stderr.toString()).toContain("git was stopped by SIGKILL");
    },
  );
});

const ENTRY_A = `  - path: tests/a.test.ts
    issue: "#100"
    reason: "Initial slow file."
`;

function baseline(...entries: string[]): string {
  return `version: 1\nfiles:\n${entries.join("")}`;
}

/** An entry for `path` in the baseline file's format. */
function entry(path: string): string {
  return `  - path: ${path}
    issue: "#100"
    reason: "Initial slow file."
`;
}

/** Move a tracked file, creating its new directory first. */
function move(root: string, from: string, to: string): void {
  mkdirSync(dirname(join(root, to)), { recursive: true });
  git(root, ["mv", from, to]);
}

function commitAll(root: string, message: string): void {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-m", message]);
}

describe("check-slow-tests-baseline paths", () => {
  test("a tracked test file inside a directory of the same name passes", () => {
    const path = "dup.test.ts/dup.test.ts";
    const root = initRepo(baseline(entry(path)), {
      [path]: "export const dup = 1;\n",
    });
    expectSpawnExit(runCheck(root), 0, "a repeated path segment");
  });
});

describe("check-slow-tests-baseline renames", () => {
  test("a renamed baselined file with its baseline path updated passes without a trailer", () => {
    const root = initRepo(baseline(ENTRY_A));
    move(root, "tests/a.test.ts", "tests/moved/a.test.ts");
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      baseline(entry("tests/moved/a.test.ts")),
    );
    commitAll(root, "move the slow test");
    const result = runCheck(root);
    expectSpawnExit(result, 0, "rename with the baseline updated");
    expect(result.stdout.toString()).toContain("no entries were added");
  });

  test("a renamed baselined file whose baseline path was not updated fails with a hint naming the new path", () => {
    const root = initRepo(baseline(ENTRY_A));
    move(root, "tests/a.test.ts", "tests/moved/a.test.ts");
    commitAll(root, "move the slow test");
    const result = runCheck(root);
    expectSpawnExit(result, 1, "rename without the baseline update");
    const stderr = result.stderr.toString();
    expect(stderr).toContain("tests/a.test.ts does not exist");
    expect(stderr).toContain("tests/moved/a.test.ts");
    expect(stderr).toContain("renamed");
    expect(stderr).not.toContain("may only shrink");
  });

  test("a path that no baselined file was renamed to still fails as an addition", () => {
    const root = initRepo(baseline(ENTRY_A));
    move(root, "tests/b.test.ts", "tests/moved/b.test.ts");
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      baseline(ENTRY_A, entry("tests/moved/b.test.ts")),
    );
    commitAll(root, "move a file that was not baselined");
    const result = runCheck(root);
    expectSpawnExit(result, 1, "renaming an unbaselined file");
    expect(result.stderr.toString()).toContain(
      "tests/moved/b.test.ts was added to the slow-tests baseline",
    );
  });

  test("a file recreated at the old path leaves the moved entry an ordinary addition", () => {
    const root = initRepo(baseline(ENTRY_A));
    move(root, "tests/a.test.ts", "tests/moved/a.test.ts");
    write(root, "tests/a.test.ts", "export const again = 4;\n");
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      baseline(ENTRY_A, entry("tests/moved/a.test.ts")),
    );
    commitAll(root, "move the slow test and add another at its old path");
    const result = runCheck(root);
    expectSpawnExit(result, 1, "two entries for one baselined file");
    expect(result.stderr.toString()).toContain("tests/moved/a.test.ts");
  });
});

describe("check-slow-tests-baseline renames git reports", () => {
  test("a rename whose old entry stays listed covers nobody and names the obsolete entry", () => {
    const root = initRepo(baseline(ENTRY_A));
    const base = gitOutput(root, ["rev-parse", "HEAD"]);
    move(root, "tests/a.test.ts", "tests/moved/a.test.ts");
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      baseline(ENTRY_A, entry("tests/moved/a.test.ts")),
    );
    commitAll(root, "move the slow test and keep both entries");
    // The precondition: git itself reports this as a rename.
    expect(
      gitOutput(root, ["diff", "--name-status", "-M", "--diff-filter=R", base]),
    ).toMatch(/^R\d+\ttests\/a\.test\.ts\ttests\/moved\/a\.test\.ts$/);
    const result = runCheck(root);
    expectSpawnExit(result, 1, "both entries kept after a rename");
    const stderr = result.stderr.toString();
    expect(stderr).toContain(
      "tests/moved/a.test.ts was added to the slow-tests baseline",
    );
    expect(stderr).toContain("already lists");
    expect(stderr).toContain("remove the obsolete tests/a.test.ts entry");
  });

  test("a rename with edits git still pairs passes with the baseline path updated", () => {
    const root = initRepo(baseline(ENTRY_A), {
      "tests/a.test.ts": `${"export const line = 1;\n".repeat(20)}`,
    });
    const base = gitOutput(root, ["rev-parse", "HEAD"]);
    move(root, "tests/a.test.ts", "tests/moved/a.test.ts");
    write(
      root,
      "tests/moved/a.test.ts",
      `${"export const line = 1;\n".repeat(20)}export const extra = 2;\n`,
    );
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      baseline(entry("tests/moved/a.test.ts")),
    );
    commitAll(root, "move and edit the slow test");
    expect(
      gitOutput(root, ["diff", "--name-status", "-M", "--diff-filter=R", base]),
    ).toMatch(/^R\d+\t/);
    expectSpawnExit(runCheck(root), 0, "an edited move git still pairs");
  });

  test("a skipped rename pairing is reported as incomplete", () => {
    const root = initRepo(baseline(ENTRY_A), {
      "tests/a.test.ts": "export const line = 1;\n".repeat(20),
      "tests/b.test.ts": "export const other = 1;\n".repeat(20),
    });
    const base = gitOutput(root, ["rev-parse", "HEAD"]);
    move(root, "tests/a.test.ts", "tests/moved/one.test.ts");
    move(root, "tests/b.test.ts", "tests/moved/two.test.ts");
    write(
      root,
      "tests/moved/one.test.ts",
      `${"export const line = 1;\n".repeat(20)}export const extra = 2;\n`,
    );
    write(
      root,
      "tests/moved/two.test.ts",
      `${"export const other = 1;\n".repeat(20)}export const extra = 2;\n`,
    );
    commitAll(root, "move and edit two files");
    const env = withoutLeakyGitEnv(process.env);
    const found = renamesSince(root, base, env);
    expect("renames" in found && found.renames.complete).toBe(true);
    const skipped = renamesSince(root, base, env, 1);
    expect("renames" in skipped && skipped.renames.complete).toBe(false);
  });
});

describe("check-slow-tests-baseline loosening", () => {
  function addedEntryRepo(message: string): string {
    const root = initRepo(baseline(ENTRY_A));
    write(
      root,
      SLOW_TESTS_BASELINE_FILE,
      baseline(ENTRY_A, entry("tests/b.test.ts")),
    );
    commitAll(root, message);
    return root;
  }

  test("an added entry passes with a Ratchet-Loosen trailer for the baseline", () => {
    const root = addedEntryRepo(
      "baseline b\n\nRatchet-Loosen: slow-tests-baseline: a person asked for it",
    );
    const result = runCheck(root);
    expectSpawnExit(result, 0, "trailer waives the addition");
    expect(result.stdout.toString()).toContain(
      "LOOSENED with a Ratchet-Loosen trailer",
    );
  });

  test("an added entry without the trailer still fails and names the trailer", () => {
    const root = addedEntryRepo("baseline b");
    const result = runCheck(root);
    expectSpawnExit(result, 1, "no trailer");
    expect(result.stderr.toString()).toContain(
      "Ratchet-Loosen: slow-tests-baseline: <reason>",
    );
  });

  test("a trailer for another rule or without a reason does not waive the addition", () => {
    const other = addedEntryRepo(
      "baseline b\n\nRatchet-Loosen: noDebugger: unrelated",
    );
    expectSpawnExit(runCheck(other), 1, "another rule's trailer");
    const bare = addedEntryRepo(
      "baseline b\n\nRatchet-Loosen: slow-tests-baseline:",
    );
    expectSpawnExit(runCheck(bare), 1, "trailer without a reason");
  });

  test("a trailer waives only additions, not a missing file", () => {
    const root = addedEntryRepo(
      "baseline b\n\nRatchet-Loosen: slow-tests-baseline: asked for",
    );
    rmSync(join(root, "tests/a.test.ts"));
    const result = runCheck(root);
    expectSpawnExit(result, 1, "missing file stays a finding");
    expect(result.stderr.toString()).toContain(
      "tests/a.test.ts does not exist",
    );
    expect(result.stderr.toString()).not.toContain("may only shrink");
    expect(result.stdout.toString()).toContain(
      "LOOSENED with a Ratchet-Loosen trailer: tests/b.test.ts was added",
    );
  });

  test("a trailer folded under another trailer's value does not waive the addition", () => {
    const root = addedEntryRepo(
      "baseline b\n\nRatchet-Loosen: noDebugger: unrelated\n  slow-tests-baseline: tucked into that value",
    );
    expectSpawnExit(runCheck(root), 1, "a folded continuation");
    const stated = addedEntryRepo(
      "baseline b\n\nRatchet-Loosen: noDebugger: unrelated\n  folded on\nRatchet-Loosen: slow-tests-baseline: stated",
    );
    expectSpawnExit(
      runCheck(stated),
      0,
      "a stated trailer beside a folded one",
    );
  });

  test("a trailer whose value starts on the next line is the trailer's own value", () => {
    const root = addedEntryRepo(
      "baseline b\n\nRatchet-Loosen:\n  slow-tests-baseline: a person asked for it",
    );
    expectSpawnExit(
      runCheck(root),
      0,
      "git reads the folded value as the trailer's",
    );
    const other = addedEntryRepo(
      "baseline b\n\nRatchet-Loosen:\n  noDebugger: unrelated\n  slow-tests-baseline: tucked",
    );
    expectSpawnExit(
      runCheck(other),
      1,
      "another rule's value stays another rule's",
    );
  });

  test.skipIf(process.platform === "win32")(
    "the log of a waived addition keeps a path with a line break on one line",
    () => {
      const path = "tests/odd\nname.test.ts";
      const root = initRepo(baseline(ENTRY_A), {
        [path]: "export const odd = 1;\n",
      });
      write(
        root,
        SLOW_TESTS_BASELINE_FILE,
        baseline(
          ENTRY_A,
          `  - path: ${JSON.stringify(path)}\n    issue: "#100"\n    reason: "Odd."\n`,
        ),
      );
      commitAll(
        root,
        "baseline odd\n\nRatchet-Loosen: slow-tests-baseline: asked for",
      );
      const result = runCheck(root);
      expectSpawnExit(result, 0, "a waived path with a line break");
      const lines = result.stdout.toString().split("\n");
      expect(
        lines.some(
          (line) =>
            line.includes("LOOSENED") &&
            line.includes("tests/odd\\u000aname.test.ts"),
        ),
      ).toBe(true);
      expect(lines.some((line) => /^\s*name\.test\.ts/.test(line))).toBe(false);
    },
  );

  test("a squash merge's message carries the trailer on a push event, not outside one", () => {
    const message =
      "feat: baseline b (#1)\n\n* baseline b\n\nRatchet-Loosen: slow-tests-baseline: asked for\n\n* later commit";
    const root = addedEntryRepo(message);
    git(root, ["update-ref", "refs/remotes/origin/main", "main"]);
    git(root, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    const event = join(root, "event.json");
    // A leaked push name selects the event parser. A leaked path alone
    // selects the event's default branch instead of origin/HEAD. A leaked
    // pull request base takes precedence over either default.
    writeFileSync(
      event,
      JSON.stringify({
        before: "0".repeat(40),
        repository: { default_branch: "feature" },
      }),
    );
    const inherited = runCheck(
      root,
      [],
      {},
      {
        ...process.env,
        GITHUB_BASE_REF: "outer-base",
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: event,
        [BASE_ENV]: "origin/outer-base",
      },
    );
    expectSpawnExit(
      inherited,
      1,
      "inherited CI settings cannot change the comparison",
    );
    expect(inherited.stderr.toString()).toContain("tests/b.test.ts");
    expectSpawnExit(
      runCheck(root, ["--base", "main"], { GITHUB_EVENT_NAME: "push" }),
      0,
      "the pushed squash commit's message",
    );
    const folded = addedEntryRepo(
      "feat: baseline b (#1)\n\n* baseline b\n\nRatchet-Loosen:\n  slow-tests-baseline: asked for\n\n* later commit",
    );
    expectSpawnExit(
      runCheck(folded, ["--base", "main"], { GITHUB_EVENT_NAME: "push" }),
      0,
      "a value that starts on the next line, in a non-final paragraph",
    );
    const prose = addedEntryRepo(
      "feat: baseline b (#1)\n\n* baseline b\nthe text Ratchet-Loosen: slow-tests-baseline: quoted in prose\n\n* later commit",
    );
    expectSpawnExit(
      runCheck(prose, ["--base", "main"], { GITHUB_EVENT_NAME: "push" }),
      1,
      "a line of prose is not a trailer",
    );
    const lower = addedEntryRepo(
      "baseline b\n\nratchet-loosen: slow-tests-baseline: lower case footer",
    );
    expectSpawnExit(runCheck(lower), 0, "git matches the key in any case");
    expectSpawnExit(
      runCheck(lower, ["--base", "main"], { GITHUB_EVENT_NAME: "push" }),
      0,
      "a push reads the same footer",
    );
    const without = addedEntryRepo("feat: baseline b (#1)\n\n* baseline b");
    expectSpawnExit(
      runCheck(without, ["--base", "main"], { GITHUB_EVENT_NAME: "push" }),
      1,
      "a push without the trailer",
    );
  });
});
