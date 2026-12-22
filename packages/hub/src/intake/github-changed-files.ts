// The comparison is addressed by two immutable commits. The response is
// useful only beside the pull and repository verification that enclosed it.
import {
  canExceptPath,
  isSourceHookExemption,
  protectionGlob,
} from "@jig/protocol/protected-paths";
import { matchesGlob } from "../core/eligibility/glob.ts";
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import { object } from "../server/wire.ts";
import { commitSha } from "./values.ts";

export const COMPARE_OPERATION = "JigCompareFiles";
export const TREE_OPERATION = "JigComparisonTree";
export type ChangedFiles = NonNullable<PullReadinessFacts["changedFiles"]>;
const FILE_LIMIT = 300;

export interface Comparison {
  readonly headSha: string;
  readonly baseSha: string;
}

function pathOf(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    value.isWellFormed() &&
    !value.includes("\0") &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
    ? value
    : undefined;
}

function comparedFile(value: unknown) {
  const file = object(value);
  const path = pathOf(file?.filename);
  if (
    !file ||
    !path ||
    !Number.isSafeInteger(file.additions) ||
    !Number.isSafeInteger(file.deletions) ||
    Number(file.additions) < 0 ||
    Number(file.deletions) < 0
  )
    return undefined;
  const prior = pathOf(file.previous_filename);
  if (file.status === "renamed" || file.status === "copied") {
    if (!prior || prior === path) return undefined;
  } else if (
    file.previous_filename !== undefined ||
    !["added", "removed", "modified", "changed", "unchanged"].includes(
      String(file.status),
    )
  ) {
    return undefined;
  }
  return {
    status: String(file.status),
    path,
    ...(prior ? { previousPath: prior } : {}),
    additions: Number(file.additions),
    deletions: Number(file.deletions),
  };
}

export function changedFiles(answer: unknown, comparison: Comparison) {
  const body = object(answer);
  const { baseSha, headSha } = comparison;
  const mergeBase = object(body?.merge_base_commit);
  if (
    commitSha(object(body?.base_commit)?.sha) !== baseSha ||
    !commitSha(mergeBase?.sha) ||
    !Array.isArray(body?.files) ||
    body.files.length >= FILE_LIMIT
  )
    return null;
  const files = body.files.map(comparedFile);
  if (files.some((file) => file === undefined)) return null;
  const complete = files.filter((file) => file !== undefined);
  if (new Set(complete.map(({ path }) => path)).size !== complete.length)
    return null;
  const inventory: ChangedFiles = {
    baseSha,
    headSha,
    files: complete.map(({ status: _status, ...file }) => file),
    paths: [
      ...new Set(
        complete.flatMap(({ path, previousPath }) =>
          previousPath ? [path, previousPath] : [path],
        ),
      ),
    ],
  };
  return {
    inventory,
    files: complete,
    baseTree: commitSha(object(object(mergeBase?.commit)?.tree)?.sha),
  };
}

type ComparedFile = NonNullable<ReturnType<typeof comparedFile>>;

/** Compare returns names without file modes. Exclusions need both trees,
 * and renames keep both names under the ordinary policy. */
export function exceptionCandidates(
  files: readonly ComparedFile[],
  globs: readonly string[],
): ComparedFile[] {
  const includes = globs.filter((glob) => !glob.startsWith("!"));
  const excludes = globs
    .filter((glob) => glob.startsWith("!"))
    .map((glob) => protectionGlob(glob));
  const renamed = new Set(
    files.flatMap(({ path, previousPath }) =>
      previousPath ? [path, previousPath] : [],
    ),
  );
  return files.filter(({ path }) => {
    if (renamed.has(path)) return false;
    if (isSourceHookExemption(path)) return true;
    return (
      excludes.length > 0 &&
      canExceptPath(path) &&
      excludes.some((glob) => matchesGlob(path, glob)) &&
      includes.some((glob) => matchesGlob(path, glob))
    );
  });
}

export function isTruncatedTree(answer: unknown, treeId: string): boolean {
  const tree = object(answer);
  return tree?.sha === treeId && tree.truncated === true;
}

export function comparisonTree(answer: unknown, treeId: string) {
  const tree = object(answer);
  if (
    tree?.sha !== treeId ||
    tree.truncated !== false ||
    !Array.isArray(tree.tree)
  )
    return undefined;
  const modes = new Map<string, string>();
  for (const value of tree.tree) {
    const entry = object(value);
    if (
      typeof entry?.path !== "string" ||
      typeof entry.mode !== "string" ||
      modes.has(entry.path)
    )
      return undefined;
    modes.set(entry.path, entry.mode);
  }
  return modes;
}

/** An executable below a source `hooks/` folder is a script, not a module. */
function regularMode(path: string, mode: string | undefined) {
  return (
    mode === "100644" || (mode === "100755" && !isSourceHookExemption(path))
  );
}

export function regularPaths(
  candidates: readonly ComparedFile[],
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
) {
  return candidates
    .filter(({ path, status }) => {
      const oldMode = before.get(path);
      const newMode = after.get(path);
      return (
        (status === "added"
          ? oldMode === undefined
          : regularMode(path, oldMode)) &&
        (status === "removed"
          ? newMode === undefined
          : regularMode(path, newMode))
      );
    })
    .map(({ path }) => path);
}

/** Keep a bounded set of verified comparisons between immutable commits. */
export function rememberComparison(
  comparisons: Map<string, ChangedFiles>,
  key: string,
  inventory: ChangedFiles,
) {
  comparisons.delete(key);
  if (comparisons.size >= 500) {
    const oldest = comparisons.keys().next();
    if (!oldest.done) comparisons.delete(oldest.value);
  }
  comparisons.set(key, inventory);
}
