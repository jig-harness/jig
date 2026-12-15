/**
 * The configuration file read through a clone (`clone-file.ts`): read as
 * the forge's default branch holds it now, and refused, so the caller reads
 * it on the forge, whenever the clone cannot be trusted to fetch it from the
 * forge itself or the branch is no longer the default. The forge is a local
 * repository a Git on `PATH` reaches at the forge's URL
 * (`fixtures/clone-file/git-shim.ts`), each read in its own process.
 */
import { requireUnshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { forgeRepositoryOf } from "../clone-file.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "clone-file");
const REPO = "example-org/example-repo";
const FORGE = `https://github.com/${REPO}.git`;
const FILE = ".config/jig.yaml";
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-clone-file-"));
  dirs.push(dir);
  return dir;
};

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0, `git ${args.join(" ")}`);
  return r.stdout.toString();
}

/**
 * The forge's repository, its `main` holding `committed` as the file (none
 * for null), and a clone whose remote names it by the forge's URL; `commit`
 * adds a commit to the forge the clone has not fetched.
 */
function world(committed: string | null) {
  const forge = temp();
  git(forge, "init", "-q", "-b", "main");
  mkdirSync(join(forge, ".config"));
  if (committed !== null) {
    writeFileSync(join(forge, FILE), committed);
    git(forge, "add", ".");
  }
  git(forge, "commit", "-q", "--allow-empty", "-m", "base");
  const clone = temp();
  git(clone, "init", "-q", "-b", "main");
  git(clone, "remote", "add", "origin", FORGE);
  const bin = temp();
  writeFakeProgram(
    join(bin, "git"),
    `#!/usr/bin/env bun\nawait import(${JSON.stringify(join(FIXTURES, "git-shim.ts"))});\n`,
  );
  const read = async (repository = REPO, branch = "main") => {
    const child = Bun.spawn(
      ["bun", join(FIXTURES, "runner.ts"), clone, repository, branch, FILE],
      {
        env: {
          ...process.env,
          JIG_USER_LAYER: "off",
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          JIG_TEST_FORGE_URL: FORGE,
          JIG_TEST_FORGE_DIR: forge,
          JIG_TEST_REAL_GIT: requireUnshimmedGit(),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    return JSON.parse(stdout) as {
      ok: boolean;
      value?: string | null;
      failure?: { reason: string };
    };
  };
  return {
    forge,
    clone,
    read,
    commit(text: string) {
      writeFileSync(join(forge, FILE), text);
      git(forge, "add", ".");
      git(forge, "commit", "-q", "-m", "change");
    },
  };
}

describe("forgeBranchFile", () => {
  it("reads the file as the forge's default branch holds it now, leaving no ref behind", async () => {
    const w = world("a: 1\n");
    w.commit("a: 2\n");
    expect(await w.read()).toEqual({ ok: true, value: "a: 2\n" });
    expect(git(w.clone, "for-each-ref", "refs/jig-dispatch")).toBe("");
    expect(git(w.clone, "for-each-ref", "refs/remotes")).toBe("");
  });

  it("is null when the branch holds no such file", async () => {
    expect(await world(null).read()).toEqual({ ok: true, value: null });
  });

  it("reads whether the file exists from the tree: a directory at its path is no file", async () => {
    const w = world(null);
    mkdirSync(join(w.forge, FILE), { recursive: true });
    writeFileSync(join(w.forge, FILE, "inner"), "x");
    git(w.forge, "add", ".");
    git(w.forge, "commit", "-q", "-m", "a directory");
    expect((await w.read()).failure?.reason).toContain("is not a file");
  });

  it("does not read a clone whose remote names another repository or another host", async () => {
    const w = world("a: 1\n");
    const other = await w.read("example-org/other-repo");
    expect(other.failure?.reason).toContain("does not name");
    git(
      w.clone,
      "remote",
      "set-url",
      "origin",
      `https://mirror.example/${REPO}.git`,
    );
    const mirror = await w.read();
    expect(mirror.failure?.reason).toContain("does not name");
  });

  it("does not read a remote with several URLs", async () => {
    const w = world("a: 1\n");
    git(
      w.clone,
      "config",
      "--add",
      "remote.origin.url",
      `https://mirror.example/${REPO}.git`,
    );
    expect((await w.read()).failure?.reason).toContain("2 URLs");
  });

  it("does not read a remote a URL rewrite redirects", async () => {
    const w = world("a: 1\n");
    git(
      w.clone,
      "config",
      "url.https://mirror.example/.insteadOf",
      "https://github.com/",
    );
    expect((await w.read()).failure?.reason).toContain("redirects");
  });

  it("does not read a branch the forge no longer names as its default", async () => {
    const w = world("a: 1\n");
    git(w.forge, "branch", "trunk");
    git(w.forge, "symbolic-ref", "HEAD", "refs/heads/trunk");
    expect((await w.read()).failure?.reason).toContain(
      "default branch is now trunk, not main",
    );
  });

  it("says what Git said when the forge does not answer, and reads no earlier copy", async () => {
    const w = world("a: 1\n");
    rmSync(w.forge, { recursive: true, force: true });
    const read = await w.read();
    expect(read.ok).toBe(false);
    expect(read.failure?.reason).toContain("git ls-remote failed");
  });
});

describe("forgeRepositoryOf", () => {
  it("names the repository of a GitHub URL in each form, and nothing for another host or path", () => {
    for (const url of [
      `https://github.com/${REPO}.git`,
      `https://github.com/${REPO}`,
      `ssh://git@github.com/${REPO}.git`,
      `git@github.com:${REPO}.git`,
      "https://GitHub.com/Example-Org/Example-Repo",
    ])
      expect([url, forgeRepositoryOf(url)]).toEqual([url, REPO]);
    for (const url of [
      `https://mirror.example/${REPO}.git`,
      `https://github.com:8443/${REPO}.git`,
      `https://github.com/${REPO}/extra`,
      `git@mirror.example:${REPO}.git`,
      `file:///srv/${REPO}.git`,
      `/srv/${REPO}.git`,
    ])
      expect([url, forgeRepositoryOf(url)]).toEqual([url, null]);
  });
});
