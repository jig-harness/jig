/**
 * A repository's branch tips and tags read through a clone (`clone-refs.ts`)
 * by one listing: the same commits the forge's repository holds, an
 * annotated tag answered by its commit, and refused, so the caller reads on
 * the forge, whenever the clone cannot be trusted to reach the forge itself.
 * The forge is a local repository a Git on `PATH` reaches at the forge's URL
 * (`fixtures/clone-file/git-shim.ts`), each read in its own process.
 */
import { requireUnshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { parseRefListing } from "../clone-refs.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "clone-file");
const REPO = "example-org/example-repo";
const FORGE = `https://github.com/${REPO}.git`;
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-clone-refs-"));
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

interface Listed {
  ok: boolean;
  heads?: Record<string, string>;
  tags?: Record<string, string>;
  failure?: { reason: string };
}

/**
 * The forge's repository with branches `main` and `release/next`, a
 * lightweight tag and an annotated one, and a clone whose remote names it by
 * the forge's URL; `read` lists its refs through the clone.
 */
function world() {
  const forge = temp();
  git(forge, "init", "-q", "-b", "main");
  git(forge, "commit", "-q", "--allow-empty", "-m", "base");
  git(forge, "tag", "v1.0.0");
  git(forge, "checkout", "-q", "-b", "release/next");
  git(forge, "commit", "-q", "--allow-empty", "-m", "next");
  git(forge, "tag", "-a", "v1.1.0", "-m", "annotated");
  git(forge, "checkout", "-q", "main");
  const clone = temp();
  git(clone, "init", "-q", "-b", "main");
  git(clone, "remote", "add", "origin", FORGE);
  const bin = temp();
  writeFakeProgram(
    join(bin, "git"),
    `#!/usr/bin/env bun\nawait import(${JSON.stringify(join(FIXTURES, "git-shim.ts"))});\n`,
  );
  const read = async (repository = REPO): Promise<Listed> => {
    const child = Bun.spawn(
      ["bun", join(FIXTURES, "refs-runner.ts"), clone, repository],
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
    return JSON.parse(stdout) as Listed;
  };
  /** The commit the forge's repository holds at `rev`, as its ref and tag reads answer. */
  const commit = (rev: string) =>
    git(forge, "rev-parse", `${rev}^{commit}`).trim();
  return { forge, clone, read, commit };
}

describe("forgeRefs", () => {
  it("lists every branch tip and tag at the commits the forge holds, an annotated tag at its commit", async () => {
    const w = world();
    const listed = await w.read();
    expect(listed.ok).toBe(true);
    expect(listed.heads).toEqual({
      main: w.commit("refs/heads/main"),
      "release/next": w.commit("refs/heads/release/next"),
    });
    expect(listed.tags).toEqual({
      "v1.0.0": w.commit("refs/tags/v1.0.0"),
      "v1.1.0": w.commit("refs/tags/v1.1.0"),
    });
    // The annotated tag's own object is not its commit: the listing peels it.
    expect(git(w.forge, "rev-parse", "v1.1.0").trim()).not.toBe(
      w.commit("refs/tags/v1.1.0"),
    );
  });

  it("lists the forge as it is now, not what the clone fetched before", async () => {
    const w = world();
    git(w.forge, "commit", "-q", "--allow-empty", "-m", "later");
    expect((await w.read()).heads?.main).toBe(w.commit("refs/heads/main"));
    expect(git(w.clone, "for-each-ref")).toBe("");
  });

  it("does not read a clone whose remote names another repository, another host or several URLs", async () => {
    const w = world();
    expect((await w.read("example-org/other-repo")).failure?.reason).toContain(
      "does not name",
    );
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
    const w = world();
    git(
      w.clone,
      "config",
      "url.https://mirror.example/.insteadOf",
      "https://github.com/",
    );
    expect((await w.read()).failure?.reason).toContain("redirects");
  });

  it("says what Git said when the forge does not answer", async () => {
    const w = world();
    rmSync(w.forge, { recursive: true, force: true });
    const read = await w.read();
    expect(read.ok).toBe(false);
    expect(read.failure?.reason).toContain("git ls-remote failed");
  });
});

describe("parseRefListing", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  it("takes a peeled line as its tag's commit, whichever order the lines come in", () => {
    const read = parseRefListing(
      `${b}\trefs/tags/v2^{}\n${a}\trefs/tags/v2\n${a}\trefs/heads/main\n`,
    );
    expect(read.ok && Object.fromEntries(read.value.tags)).toEqual({ v2: b });
    expect(read.ok && Object.fromEntries(read.value.heads)).toEqual({
      main: a,
    });
  });

  it("refuses a listing with a line that does not read", () => {
    const read = parseRefListing(`${a}\trefs/heads/main\nnot a ref line\n`);
    expect(read.ok).toBe(false);
  });
});
