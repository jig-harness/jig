// Scope: the git side of the package checks: a revision or the working tree
// as a snapshot source, the merge base with the default branch, and the
// changed files with their old paths, so a move or a deletion is seen from
// both ends.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { swallow } from "../../plugin/shared/errors.ts";
import { git } from "../plugin/artifact.ts";
import type { Source } from "./boundaries.ts";

/** A changed file: its path now, and where it was when it moved. */
export interface Change {
  path: string;
  /** Set for a rename or a copy: the path at the base. */
  oldPath?: string;
  /** True when the file is gone at the candidate; `path` is then its old path. */
  deleted?: boolean;
}

/** The source of the files at `rev`, read from git's objects. */
export function revisionSource(repo: string, rev: string): Source {
  return {
    files: () =>
      git(repo, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", rev])
        .split("\0")
        .filter(Boolean),
    read: (path) => {
      try {
        return git(repo, ["show", `${rev}:${path}`]);
      } catch (error) {
        swallow(error, `${path} does not exist at ${rev}`);
        return undefined;
      }
    },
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

/** The merge base of HEAD and `ref`, or undefined when there is none. */
export function mergeBase(repo: string, ref: string): string | undefined {
  try {
    return git(repo, ["merge-base", "HEAD", ref]).trim() || undefined;
  } catch (error) {
    swallow(error, `no merge base of HEAD and ${ref}`);
    return undefined;
  }
}

/**
 * The files that differ between `base` and the working tree, renames
 * detected, and the untracked files. Throws when git cannot say.
 */
export function changesSince(repo: string, base: string): Change[] {
  const tokens = git(repo, [
    "diff",
    "--name-status",
    "-z",
    "-M",
    "--no-ext-diff",
    base,
  ])
    .split("\0")
    .filter(Boolean);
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
