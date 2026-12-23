import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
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

describe("checkoutBoundaries", () => {
  test("maps ordinary clones, bare repos, linked worktrees and symlinks to their checkout boundaries", () => {
    const root = makeRoot();
    const repo = join(root, "repo");
    const repoGit = join(repo, ".git");
    mkdirSync(join(repoGit, "objects"), { recursive: true });
    mkdirSync(join(repo, "sub"));

    // Ordinary clone by .git directory, working tree root, or subdirectory.
    expect(checkoutBoundaries([repoGit])).toEqual([repo]);
    expect(checkoutBoundaries([repo])).toEqual([repo]);
    expect(checkoutBoundaries([join(repo, "sub")])).toEqual([repo]);

    // Symlink pointing directly to .git still finds the working tree root.
    const linkToGit = join(root, "link-to-git");
    symlinkSync(repoGit, linkToGit);
    expect(checkoutBoundaries([linkToGit])).toEqual([repo]);

    // Bare repository has no working tree above it and stays excluded itself.
    const bare = join(root, "bare.git");
    mkdirSync(join(bare, "objects"), { recursive: true });
    expect(checkoutBoundaries([bare])).toEqual([bare]);

    // Linked worktree by .git file, working tree root, and admin gitdir.
    const linked = join(root, "linked");
    const admin = join(repoGit, "worktrees", "linked");
    mkdirSync(linked, { recursive: true });
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(linked, ".git"), `gitdir: ${admin}\n`);
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), `${join(linked, ".git")}\n`);

    expect(checkoutBoundaries([join(linked, ".git")]).sort()).toEqual(
      [linked, repo].sort(),
    );
    expect(checkoutBoundaries([linked]).sort()).toEqual([linked, repo].sort());
    expect(checkoutBoundaries([admin]).sort()).toEqual([linked, repo].sort());

    // A pruned/missing linked worktree in admin/gitdir is skipped rather than adding a nonexistent path.
    const prunedAdmin = join(repoGit, "worktrees", "pruned");
    mkdirSync(prunedAdmin, { recursive: true });
    writeFileSync(join(prunedAdmin, "commondir"), "../..\n");
    writeFileSync(
      join(prunedAdmin, "gitdir"),
      `${join(root, "gone-worktree", ".git")}\n`,
    );
    expect(checkoutBoundaries([prunedAdmin])).toEqual([repo]);

    // Separated gitdir via symlink excludes both working tree and external gitdir.
    const separated = join(root, "separated");
    const externalGit = join(root, "external.git");
    mkdirSync(separated, { recursive: true });
    mkdirSync(join(externalGit, "objects"), { recursive: true });
    symlinkSync(externalGit, join(separated, ".git"));
    expect(checkoutBoundaries([join(separated, ".git")]).sort()).toEqual(
      [externalGit, separated].sort(),
    );
    expect(checkoutBoundaries([separated]).sort()).toEqual(
      [externalGit, separated].sort(),
    );
  });

  test("preserves missing and relative paths for fail-closed handling and ignores non-git pointer targets", () => {
    const root = makeRoot();
    const missing = join(root, "missing");
    expect(checkoutBoundaries([missing])).toEqual([missing]);
    expect(checkoutBoundaries(["relative/checkout"])).toEqual([
      "relative/checkout",
    ]);

    // A crafted .git file pointing at filesystem root or a non-git directory
    // must not add that target as an untrusted boundary.
    const crafted = join(root, "crafted");
    mkdirSync(crafted, { recursive: true });
    writeFileSync(join(crafted, ".git"), `gitdir: ${parse(root).root}\n`);
    expect(checkoutBoundaries([join(crafted, ".git")])).toEqual([crafted]);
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
    symlinkSync(work, linkIntoRepo);
    expect(launchCheckouts(linkIntoRepo)).toEqual([repo]);

    const missingCwd = join(root, "deleted-cwd");
    expect(launchCheckouts(missingCwd)).toEqual([missingCwd]);

    const studyBounds = studyCheckouts({
      git_dir: join(repo, ".git"),
      catalogs: [{ gitDir: join(catalog, ".git") }],
    });
    expect(studyBounds.sort()).toEqual([catalog, repo].sort());

    const third = join(root, "third");
    mkdirSync(join(third, ".git", "objects"), { recursive: true });
    expect(judgeCheckouts(studyBounds, third).sort()).toEqual(
      [catalog, repo, third].sort(),
    );
    expect(judgeCheckouts(studyBounds, plain).sort()).toEqual(
      [catalog, repo].sort(),
    );
  });
});
