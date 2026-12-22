// Scope: the git side of the package checks: a revision or the working tree
// as a snapshot source, the merge base with the default branch, and the
// changed files with their old paths, so a move or a deletion is seen from
// both ends.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitEnv, git } from "../plugin/artifact.ts";
import { exitProblem } from "./exit-status.ts";
import type { Source } from "./boundaries.ts";

/** A changed file: its path now, and where it was when it moved. */
export interface Change {
  path: string;
  /** Set for a rename or a copy: the path at the base. */
  oldPath?: string;
  /** True when the file is gone at the candidate; `path` is then its old path. */
  deleted?: boolean;
}

/**
 * The source of the files at `rev`, read from git's objects. Whether a file
 * exists comes from the tree listing; any other failure of `git show` throws,
 * so an unreadable file is never taken for an absent one.
 */
export function revisionSource(repo: string, rev: string): Source {
  let listing: string[] | undefined;
  const files = (): string[] => {
    listing ??= git(repo, [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      "--full-tree",
      rev,
    ])
      .split("\0")
      .filter(Boolean);
    return listing;
  };
  return {
    files,
    read: (path) =>
      files().includes(path)
        ? git(repo, ["show", `${rev}:${path}`])
        : undefined,
  };
}

/** The tracked and untracked (not ignored) files of the working tree, as on disk. */
export function worktreeSource(repo: string): Source {
  return {
    files: () =>
      [
        ...new Set(
          git(repo, [
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
          ])
            .split("\0")
            .filter(Boolean),
        ),
      ].filter((path) => existsSync(join(repo, path))),
    read: (path) => {
      const file = join(repo, path);
      return existsSync(file) ? readFileSync(file, "utf8") : undefined;
    },
  };
}

/** Git failed in a way that is not an answer (not "no common ancestor"). */
class GitSourceError extends Error {
  override name = "GitSourceError";
}

/**
 * The merge base of HEAD and `ref`, or undefined when they share no
 * ancestor (git exits 1). Any other failure throws with git's message.
 */
export function mergeBase(repo: string, ref: string): string | undefined {
  const done = Bun.spawnSync(["git", "-C", repo, "merge-base", "HEAD", ref], {
    env: gitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (done.exitCode === 1) return undefined;
  const problem = exitProblem(`git merge-base HEAD ${ref}`, done);
  if (problem)
    throw new GitSourceError(`${problem}: ${done.stderr.toString().trim()}`);
  return done.stdout.toString().trim() || undefined;
}

/** The commit HEAD names. */
export function headCommit(repo: string): string {
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

/** Parse `git diff --name-status -z -M` output into `Change[]`. */
export function parseNameStatusDiff(raw: string): Change[] {
  const tokens = raw.split("\0").filter(Boolean);
  const changes: Change[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i++] ?? "";
      const path = tokens[i++] ?? "";
      changes.push({ path, oldPath });
    } else {
      const path = tokens[i++] ?? "";
      changes.push(status === "D" ? { path, deleted: true } : { path });
    }
  }
  return changes;
}

/**
 * The files that differ between `base` and the working tree, renames
 * detected, and the untracked files. Throws when git cannot say.
 */
export function changesSince(repo: string, base: string): Change[] {
  const changes = parseNameStatusDiff(
    git(repo, ["diff", "--name-status", "-z", "-M", "--no-ext-diff", base]),
  );
  const untracked = git(repo, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ])
    .split("\0")
    .filter(Boolean);
  for (const path of untracked) changes.push({ path });
  return changes;
}
