import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { FALLBACK_BASE_REF, resolveBaseRef } from "./base-ref.ts";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A throwaway repository with the given `.config/jig.yaml` and no remote. */
function repository(config?: string, head?: string): string {
  const root = mkdtempSync(join(tmpdir(), "jig-base-ref-"));
  roots.push(root);
  if (config !== undefined) {
    mkdirSync(dirname(join(root, ".config/jig.yaml")), { recursive: true });
    writeFileSync(join(root, ".config/jig.yaml"), config);
  }
  const run = (...args: string[]) =>
    expectSpawnExit(
      Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: root, env: withoutLeakyGitEnv(process.env) },
      ),
      0,
      args.join(" "),
    );
  run("init", "-q");
  run("commit", "-q", "--allow-empty", "-m", "base");
  if (head !== undefined) {
    run("update-ref", `refs/remotes/origin/${head}`, "HEAD");
    run(
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      `refs/remotes/origin/${head}`,
    );
  }
  return root;
}

const environment = (
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> => ({
  JIG_HOME: process.env.JIG_HOME,
  JIG_USER_LAYER: "off",
  ...extra,
});

test("with nothing set the base is the origin/main tracking ref", () => {
  expect(resolveBaseRef(repository(), environment())).toBe(
    "refs/remotes/origin/main",
  );
  expect(FALLBACK_BASE_REF).toBe("refs/remotes/origin/main");
});

test("the remote's HEAD names the base when nothing else does", () => {
  expect(resolveBaseRef(repository(undefined, "hub-1.0"), environment())).toBe(
    "refs/remotes/origin/hub-1.0",
  );
});

test("repository.base_branch wins over the remote's HEAD", () => {
  const root = repository("repository:\n  base_branch: hub-1.0\n", "main");
  expect(resolveBaseRef(root, environment())).toBe(
    "refs/remotes/origin/hub-1.0",
  );
});

test("repository.base_branch alone names the base in a clone without a remote HEAD", () => {
  const root = repository("repository:\n  base_branch: hub-1.0\n");
  expect(resolveBaseRef(root, environment())).toBe(
    "refs/remotes/origin/hub-1.0",
  );
});

test("DRIVE_PR_BASE_BRANCH wins over the configuration and the remote's HEAD", () => {
  const root = repository("repository:\n  base_branch: release\n", "main");
  expect(
    resolveBaseRef(root, environment({ DRIVE_PR_BASE_BRANCH: "hub-1.0" })),
  ).toBe("refs/remotes/origin/hub-1.0");
});

test("an empty DRIVE_PR_BASE_BRANCH is unset", () => {
  const root = repository("repository:\n  base_branch: hub-1.0\n");
  expect(resolveBaseRef(root, environment({ DRIVE_PR_BASE_BRANCH: " " }))).toBe(
    "refs/remotes/origin/hub-1.0",
  );
});

test("repository.remote qualifies the base", () => {
  const root = repository("repository:\n  remote: upstream\n");
  expect(
    resolveBaseRef(root, environment({ DRIVE_PR_BASE_BRANCH: "hub-1.0" })),
  ).toBe("refs/remotes/upstream/hub-1.0");
});

test("a value git would read as an option or a range is refused", () => {
  const root = repository();
  for (const name of ["--upload-pack=x", "a..b~1", "a b"])
    expect(() =>
      resolveBaseRef(root, environment({ DRIVE_PR_BASE_BRANCH: name })),
    ).toThrow("DRIVE_PR_BASE_BRANCH is not a branch name");
  expect(() =>
    resolveBaseRef(
      repository("repository:\n  base_branch: ~x\n"),
      environment(),
    ),
  ).toThrow("repository.base_branch is not a branch name");
});

test("a value git reads as a reflog, a range or a lock file is refused as a branch", () => {
  const root = repository();
  for (const name of ["main@{1}", "a..b", "topic.lock", "@", "a//b", "x."])
    expect(() =>
      resolveBaseRef(root, environment({ DRIVE_PR_BASE_BRANCH: name })),
    ).toThrow("DRIVE_PR_BASE_BRANCH is not a branch name");
});

test("a remote git would read as an option, and a repository that is not a mapping, are refused", () => {
  expect(() =>
    resolveBaseRef(
      repository("repository:\n  remote: --upload-pack=x\n"),
      environment({ DRIVE_PR_BASE_BRANCH: "hub-1.0" }),
    ),
  ).toThrow("repository.remote must be a git remote name");
  expect(() =>
    resolveBaseRef(
      repository("repository: just-a-string\n"),
      environment({ DRIVE_PR_BASE_BRANCH: "hub-1.0" }),
    ),
  ).toThrow("repository must be a mapping");
});

test("a local branch spelled like the tracking ref cannot answer for it", () => {
  const root = repository(undefined, "trunk");
  const git = (...args: string[]) =>
    Bun.spawnSync(
      ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: root, env: withoutLeakyGitEnv(process.env) },
    );
  const oid = (revision: string): string => {
    const child = git("rev-parse", revision);
    expectSpawnExit(child, 0, `rev-parse ${revision}`);
    return child.stdout.toString().trim();
  };
  const tracked = oid("HEAD");
  // A local branch and a tag spelled `origin/trunk` at another commit make the
  // short spelling of the remote-tracking ref ambiguous, or resolve it wrongly.
  expectSpawnExit(
    git("commit", "-q", "--allow-empty", "-m", "other"),
    0,
    "commit",
  );
  expectSpawnExit(
    git("update-ref", "refs/heads/origin/trunk", "HEAD"),
    0,
    "branch",
  );
  expectSpawnExit(
    git("update-ref", "refs/tags/origin/trunk", "HEAD"),
    0,
    "tag",
  );
  const base = resolveBaseRef(root, environment());
  expect(base).toBe("refs/remotes/origin/trunk");
  expect(oid(base)).toBe(tracked);
  expect(oid("origin/trunk")).not.toBe(tracked);
});

test("a null repository.base_branch is unset, as drive-pr reads it; a blank one is refused", () => {
  const unset = repository("repository:\n  base_branch: null\n", "hub-1.0");
  expect(resolveBaseRef(unset, environment())).toBe(
    "refs/remotes/origin/hub-1.0",
  );
  const blank = repository("repository:\n  base_branch: ''\n", "hub-1.0");
  expect(() => resolveBaseRef(blank, environment())).toThrow(
    "repository.base_branch must be a nonempty string",
  );
});

test("a remote HEAD git cannot read or that names no branch of the remote is refused", () => {
  const corrupt = repository(undefined, "hub-1.0");
  writeFileSync(join(corrupt, ".git/refs/remotes/origin/HEAD"), "ref: \n");
  expect(() => resolveBaseRef(corrupt, environment())).toThrow(
    "git could not read refs/remotes/origin/HEAD",
  );
  const elsewhere = repository(undefined, "hub-1.0");
  writeFileSync(
    join(elsewhere, ".git/refs/remotes/origin/HEAD"),
    "ref: refs/heads/main\n",
  );
  expect(() => resolveBaseRef(elsewhere, environment())).toThrow(
    "is not a branch of origin",
  );
  const dangling = repository(undefined, "hub-1.0");
  writeFileSync(
    join(dangling, ".git/refs/remotes/origin/HEAD"),
    "ref: refs/remotes/origin/not-fetched\n",
  );
  expect(resolveBaseRef(dangling, environment())).toBe(
    "refs/remotes/origin/not-fetched",
  );
});
