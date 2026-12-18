import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
});
