/**
 * The configuration and the catalog as a trusted base commit holds them.
 *
 * A change is classified, and its catalog's fields are accepted, by what the
 * base says: read from the checkout, a branch could declare a field for
 * itself, or move its own files to an area that owes no review. Every file
 * inside the repository is read from the commit; the user and environment
 * layers, and a path outside the repository, are the host's own, which no
 * change can edit, and are read as they are.
 */
import { realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { nonEmpty, OVERLAY_RELPATH } from "../config-layers.ts";
import { layeredConfig } from "../consumer.ts";
import { swallow } from "../errors.ts";
import { GitContextError, GitError, type GitRunner } from "./resolve.ts";

/** The commit a change is judged by. */
export interface PolicyBase {
  /** The revision as the caller gave it, for messages. */
  ref: string;
  commit: string;
  /** The top directory of the working tree git runs in. */
  top: string;
  git: GitRunner;
}

/** A path as the base knows it: inside the repository, with its text or `null` when the base lacks it. */
export interface BaseFile {
  path: string;
  text: string | null;
}

/** A path the base holds as something other than a regular file. */
export class BaseFileError extends Error {}

/** The commit `ref` names; a base this clone does not hold is refused with how to get it. */
export function policyBase(ref: string, git: GitRunner): PolicyBase {
  if (!ref.trim() || ref.startsWith("-") || /[\r\n\0]/.test(ref))
    throw new GitContextError(
      `the base ${JSON.stringify(ref)} is not a revision: it is empty, starts with \`-\` or holds a line break`,
    );
  let commit: string;
  try {
    commit = git([
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{commit}`,
    ]).trim();
  } catch (err) {
    const fetch = ref.startsWith("origin/")
      ? `git fetch origin ${ref.slice("origin/".length)}`
      : "git fetch origin <branch>, then --base origin/<branch>";
    throw new GitError(
      `the base ${ref} is not in this clone, so the change cannot be judged by its catalog: fetch it first (${fetch}); ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const top = git(["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
  return { ref, commit, top, git };
}

/** Where `path` really is; its parent's real place when it does not exist. */
function located(path: string): string {
  try {
    return realpathSync(path);
  } catch (err) {
    swallow(err, "the path is not on disk; its parent says where it would be");
  }
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch (err) {
    swallow(err, "nor is its parent; the path is taken as written");
    return path;
  }
}

/** `path` (absolute) as git names it below `top`, or `null` when it lies outside. */
function insideTop(top: string, path: string): string | null {
  // As written first: a link inside the repository is the repository's.
  for (const [from, to] of [
    [top, path],
    [located(top), located(path)],
  ] as const) {
    const rel = relative(from, to);
    if (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel)
    )
      return rel.split(sep).join("/");
  }
  return null;
}

/** The base's copy of the file at `path` (absolute), or `null` for one outside the repository. */
export function baseFile(base: PolicyBase, path: string): BaseFile | null {
  const inside = insideTop(base.top, path);
  if (inside === null) return null;
  const entry = base
    .git(["ls-tree", "-z", "--full-tree", base.commit, "--", inside])
    .split("\0")[0];
  if (!entry) return { path: inside, text: null };
  const [mode = "", , blob = ""] = entry.split("\t", 1)[0]?.split(" ") ?? [];
  if (!mode.startsWith("100"))
    throw new BaseFileError(
      `${inside} is not a regular file at the base ${base.ref}: name the file itself, not a link or a directory`,
    );
  return { path: inside, text: base.git(["cat-file", "blob", blob]) };
}

/**
 * The merged configuration with the repository's file as the base holds it,
 * one `JIG_OVERLAY` names inside the repository included, and that file's
 * path when it comes from the base.
 */
export function baseConfig(
  base: PolicyBase,
  root: string,
): { values: Record<string, unknown>; path: string | null } {
  const named = nonEmpty(process.env.JIG_OVERLAY);
  const file = baseFile(
    base,
    named === undefined ? join(root, OVERLAY_RELPATH) : resolve(named),
  );
  return file === null
    ? { values: layeredConfig(root).values, path: null }
    : {
        values: layeredConfig(root, process.env, file.text).values,
        path: file.path,
      };
}
