// When the merge base has to be counted only once.
//
// The base is counted under its own configuration and under the head's. The
// second count repeats the first when the base already holds the head's
// configuration, and the first count left the base as it found it. Both are
// established here from the files themselves; anything else, and any doubt,
// has the base counted twice.
import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { GitQueryFn } from "./ratchet-fast.ts";
import type { Measured, RatchetConfig } from "./ratchet-types.ts";

/** A larger file is not compared, so it counts as different. */
const MAX_COMPARED_BYTES = 16 * 1024 * 1024;

/**
 * The entry at `path` below `tree`, "absent" when there is none, or undefined
 * when a link is on the way or at its end: what it leads to is not the tree's.
 */
function entryAt(tree: string, path: string): Stats | "absent" | undefined {
  let at = tree;
  let entry: Stats | undefined;
  for (const segment of path.split("/")) {
    if (entry !== undefined && !entry.isDirectory()) return "absent";
    at = join(at, segment);
    entry = lstatSync(at, { throwIfNoEntry: false });
    if (entry === undefined) return "absent";
    if (entry.isSymbolicLink()) return undefined;
  }
  return entry;
}

function sameFolder(a: string, b: string, path: string): boolean {
  const names = readdirSync(join(a, path)).sort();
  const others = readdirSync(join(b, path)).sort();
  return (
    names.length === others.length &&
    names.every(
      (name, i) => name === others[i] && samePath(a, b, `${path}/${name}`),
    )
  );
}

/** Whether `path` holds the same entries, permissions and bytes in both trees. */
function samePath(a: string, b: string, path: string): boolean {
  const left = entryAt(a, path);
  const right = entryAt(b, path);
  if (left === undefined || right === undefined) return false;
  if (left === "absent" || right === "absent") return left === right;
  // The mode holds the entry's type too.
  if (left.mode !== right.mode) return false;
  if (left.isDirectory()) return sameFolder(a, b, path);
  return (
    left.isFile() &&
    left.size === right.size &&
    left.size <= MAX_COMPARED_BYTES &&
    readFileSync(join(a, path)).equals(readFileSync(join(b, path)))
  );
}

/**
 * Whether `tree` holds the head's configuration and support files already:
 * the paths `copyHeadConfiguration` would copy, files git ignores included.
 */
export function holdsHeadConfiguration(
  root: string,
  tree: string,
  config: RatchetConfig,
): boolean {
  return [
    ...config.configs.map((c) => c.path),
    ...(config.support ?? []),
  ].every((path) => samePath(root, tree, path));
}

/** Everything in `tree` that is not as its commit has it. */
const strayFiles = (tree: string, git: GitQueryFn): string | undefined =>
  git(["status", "--porcelain", "-z", "-uall", "--ignored"], tree);

function allMeasured(
  results: Map<string, Measured | Error>,
): Map<string, Measured> | undefined {
  const measured = new Map<string, Measured>();
  for (const [name, result] of results) {
    if (result instanceof Error) return undefined;
    measured.set(name, result);
  }
  return measured;
}

/**
 * Call this before the base at `tree` is counted under its own configuration,
 * and the answer with those counts. It returns them when a count under the
 * head's configuration would repeat them, else undefined: also when a counter
 * failed, so that its second run reports the failure, and when a command
 * changed the tree, since its second run could then answer differently.
 */
export function countedOnce(
  root: string,
  tree: string,
  config: RatchetConfig,
  git: GitQueryFn,
): (own: Map<string, Measured | Error>) => Map<string, Measured> | undefined {
  const before = holdsHeadConfiguration(root, tree, config)
    ? strayFiles(tree, git)
    : undefined;
  return (own) =>
    before !== undefined && strayFiles(tree, git) === before
      ? allMeasured(own)
      : undefined;
}
