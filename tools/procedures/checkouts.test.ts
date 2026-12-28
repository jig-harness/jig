import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import {
  checkoutBoundaries,
  judgeCheckouts,
  launchCheckouts,
  studyCheckouts,
} from "./checkouts.ts";
import { objectsDirectory } from "./history-git.ts";
import { gitIn } from "./test-repo.ts";

/** More blank lines than boundary discovery reads of one Git metadata file. */
const PADDING = "\n".repeat(64 * 1024 + 1);
const directoryLinkType = process.platform === "win32" ? "junction" : "dir";

function verified(result: ReturnType<typeof checkoutBoundaries>): string[] {
  if (!result.ok) throw new Error(result.failure.reason);
  return result.value;
}

const roots: string[] = [];

function makeRoot(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jig-checkouts-")));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function repositoryWithWorktree(root: string, bare: boolean) {
  const repo = join(root, "primary");
  gitIn(root, ["init", "--quiet", "-b", "main", repo]);
  gitIn(repo, ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const gitDir = bare ? join(root, "bare.git") : join(repo, ".git");
  if (bare) gitIn(root, ["clone", "--quiet", "--bare", repo, gitDir]);
  const linked = join(root, "linked checkout");
  gitIn(root, [
    "--git-dir",
    gitDir,
    "worktree",
    "add",
    "--quiet",
    "--detach",
    linked,
  ]);
  return { gitDir, linked, mainBoundary: bare ? gitDir : repo };
}

describe("checkoutBoundaries", () => {
  test.each(["bare", "ordinary"] as const)(
    "excludes every linked checkout when a study names a %s common Git directory",
    (kind) => {
      const root = makeRoot();
      const { gitDir, linked, mainBoundary } = repositoryWithWorktree(
        root,
        kind === "bare",
      );
      const other = join(root, "second linked checkout");
      gitIn(root, [
        "--git-dir",
        gitDir,
        "worktree",
        "add",
        "--quiet",
        "--detach",
        other,
      ]);
      const paths = studyCheckouts({ git_dir: gitDir, catalogs: [] });

      expect(verified(judgeCheckouts(paths, root)).sort()).toEqual(
        [mainBoundary, linked, other].sort(),
      );
    },
  );

  test("uses the launch checkout when an unrelated sibling registration is stale", () => {
    const root = makeRoot();
    const { linked, mainBoundary } = repositoryWithWorktree(root, false);
    rmSync(join(linked, ".git"));

    expect(verified(judgeCheckouts([], mainBoundary))).toEqual([mainBoundary]);
  });

  test("refuses a bare repository with an unverifiable linked checkout", () => {
    const root = makeRoot();
    const { gitDir, linked } = repositoryWithWorktree(root, true);
    rmSync(join(linked, ".git"));
    const paths = studyCheckouts({ git_dir: gitDir, catalogs: [] });

    expect(judgeCheckouts(paths, root)).toMatchObject({ ok: false });
  });

  test("refuses a registered checkout whose Git pointer is too large to verify", () => {
    const root = makeRoot();
    const { gitDir, linked } = repositoryWithWorktree(root, false);
    const pointer = join(linked, ".git");
    writeFileSync(pointer, readFileSync(pointer, "utf8") + PADDING);
    expect(objectsDirectory(pointer)).toEqual({
      ok: true,
      value: join(gitDir, "objects"),
    });

    const paths = studyCheckouts({ git_dir: pointer, catalogs: [] });
    expect(judgeCheckouts(paths, root)).toMatchObject({ ok: false });
  });

  test.each([".git", "commondir"] as const)(
    "excludes every checkout of the repository history reads through an oversized %s file",
    (oversized) => {
      const root = makeRoot();
      const { gitDir, linked, mainBoundary } = repositoryWithWorktree(
        root,
        false,
      );
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      const pointer = join(elsewhere, ".git");
      if (oversized === ".git") {
        writeFileSync(pointer, `gitdir: ${gitDir}\n${PADDING}`);
      } else {
        mkdirSync(pointer);
        writeFileSync(join(pointer, "commondir"), gitDir + PADDING);
      }
      expect(objectsDirectory(pointer)).toEqual({
        ok: true,
        value: join(gitDir, "objects"),
      });

      const paths = studyCheckouts({ git_dir: pointer, catalogs: [] });
      expect(verified(judgeCheckouts(paths, root)).sort()).toEqual(
        [elsewhere, linked, mainBoundary].sort(),
      );
    },
  );

  test("maps ordinary clones, bare repos, linked worktrees and symlinks to their checkout boundaries", () => {
    const root = makeRoot();
    const repo = join(root, "repo");
    const repoGit = join(repo, ".git");
    mkdirSync(join(repoGit, "objects"), { recursive: true });
    mkdirSync(join(repo, "sub"));

    // Ordinary clone by .git directory, working tree root, or subdirectory.
    expect(verified(checkoutBoundaries([repoGit]))).toEqual([repo]);
    expect(verified(checkoutBoundaries([repo]))).toEqual([repo]);
    expect(verified(checkoutBoundaries([join(repo, "sub")]))).toEqual([repo]);

    // Symlink pointing directly to .git still finds the working tree root.
    const linkToGit = join(root, "link-to-git");
    symlinkSync(repoGit, linkToGit, directoryLinkType);
    expect(verified(checkoutBoundaries([linkToGit]))).toEqual([repo]);

    // Bare repository has no working tree above it and stays excluded itself.
    const bare = join(root, "bare.git");
    gitIn(root, ["init", "--quiet", "--bare", bare]);
    expect(verified(checkoutBoundaries([bare]))).toEqual([bare]);

    // Linked worktree by .git file, working tree root, and admin gitdir.
    const linked = join(root, "linked");
    const admin = join(repoGit, "worktrees", "linked");
    mkdirSync(linked, { recursive: true });
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(linked, ".git"), `gitdir: ${admin}\n`);
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), `${join(linked, ".git")}\n`);

    expect(verified(checkoutBoundaries([join(linked, ".git")])).sort()).toEqual(
      [linked, repo].sort(),
    );
    expect(verified(checkoutBoundaries([linked])).sort()).toEqual(
      [linked, repo].sort(),
    );
    expect(verified(checkoutBoundaries([admin])).sort()).toEqual(
      [linked, repo].sort(),
    );

    // The common Git directory alone does not establish a linked worktree boundary.
    const prunedAdmin = join(repoGit, "worktrees", "pruned");
    mkdirSync(prunedAdmin, { recursive: true });
    writeFileSync(join(prunedAdmin, "commondir"), "../..\n");
    writeFileSync(
      join(prunedAdmin, "gitdir"),
      `${join(root, "gone-worktree", ".git")}\n`,
    );
    expect(checkoutBoundaries([prunedAdmin])).toMatchObject({ ok: false });

    // Separated gitdir via symlink excludes both working tree and external gitdir.
    const separated = join(root, "separated");
    const externalGit = join(root, "external.git");
    mkdirSync(separated, { recursive: true });
    mkdirSync(join(externalGit, "objects"), { recursive: true });
    symlinkSync(externalGit, join(separated, ".git"), directoryLinkType);
    expect(
      verified(checkoutBoundaries([join(separated, ".git")])).sort(),
    ).toEqual([externalGit, separated].sort());
    expect(verified(checkoutBoundaries([separated])).sort()).toEqual(
      [externalGit, separated].sort(),
    );
  });

  test.each(["target", "catalog"] as const)(
    "rejects a directly named separate Git directory in the study %s",
    (role) => {
      const root = makeRoot();
      const checkout = join(root, "checkout");
      const gitDir = join(root, "repository-data");
      const bare = join(root, "bare.git");
      gitIn(root, ["init", "--quiet", "--separate-git-dir", gitDir, checkout]);
      gitIn(root, ["init", "--quiet", "--bare", bare]);

      const paths = studyCheckouts({
        git_dir: role === "target" ? gitDir : bare,
        catalogs: role === "catalog" ? [{ gitDir }] : [],
      });
      expect(judgeCheckouts(paths, root)).toMatchObject({ ok: false });
      expect(
        verified(judgeCheckouts([join(checkout, ".git")], root)).sort(),
      ).toEqual([checkout, gitDir].sort());
    },
  );

  test("preserves missing and relative paths for fail-closed handling and ignores non-git pointer targets", () => {
    const root = makeRoot();
    const missing = join(root, "missing");
    expect(verified(checkoutBoundaries([missing]))).toEqual([missing]);
    expect(verified(checkoutBoundaries(["relative/checkout"]))).toEqual([
      "relative/checkout",
    ]);

    // A crafted .git file pointing at filesystem root or a non-git directory
    // must not add that target as an untrusted boundary.
    const crafted = join(root, "crafted");
    mkdirSync(crafted, { recursive: true });
    writeFileSync(join(crafted, ".git"), `gitdir: ${parse(root).root}\n`);
    expect(verified(checkoutBoundaries([join(crafted, ".git")]))).toEqual([
      crafted,
    ]);
  });
});

describe("launchCheckouts, studyCheckouts and judgeCheckouts", () => {
  test("returns no launch checkout outside a Git working tree, and finds checkouts inside one", () => {
    const root = makeRoot();
    const plain = join(root, "home");
    const repo = join(root, "repo");
    const work = join(repo, "sub");
    const catalog = join(root, "catalog");
    mkdirSync(plain, { recursive: true });
    mkdirSync(join(repo, ".git", "objects"), { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(join(catalog, ".git", "objects"), { recursive: true });

    expect(launchCheckouts(plain)).toEqual([]);
    expect(launchCheckouts(work)).toEqual([repo]);

    const linkIntoRepo = join(root, "cwd-link");
    symlinkSync(work, linkIntoRepo, directoryLinkType);
    expect(launchCheckouts(linkIntoRepo)).toEqual([repo]);

    const missingCwd = join(root, "deleted-cwd");
    expect(launchCheckouts(missingCwd)).toEqual([missingCwd]);

    const studyBounds = studyCheckouts({
      git_dir: join(repo, ".git"),
      catalogs: [{ gitDir: join(catalog, ".git") }],
    });
    expect(studyBounds).toEqual([join(repo, ".git"), join(catalog, ".git")]);

    const third = join(root, "third");
    mkdirSync(join(third, ".git", "objects"), { recursive: true });
    expect(verified(judgeCheckouts(studyBounds, third)).sort()).toEqual(
      [catalog, repo, third].sort(),
    );
    expect(verified(judgeCheckouts(studyBounds, plain)).sort()).toEqual(
      [catalog, repo].sort(),
    );
  });
});
