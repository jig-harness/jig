/**
 * Checkout boundaries excluded when resolving a judge's credential command.
 *
 * A procedure may launch from one checkout while studying another
 * (`study.git_dir`) and reading pinned local catalogs (`study.catalogs`).
 * Every Git working tree or bare repository reachable from those paths is an
 * untrusted boundary, alongside any Git working tree around the launch
 * directory. Outside a Git working tree (such as the user's home directory or
 * filesystem root), the launch directory itself adds no boundary so host tools
 * on `PATH` remain reachable.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { swallow } from "../../plugin/shared/errors.ts";
import { treeAbove } from "./grants.ts";

/** Maximum pointer hops (`gitdir:` / `commondir`) followed per checkout path. */
const MAX_HOPS = 8;
/** Maximum bytes read from a Git pointer or metadata file (`gitdir`, `commondir`). */
const MAX_POINTER_BYTES = 64 * 1024;

function isFullPath(path: string): boolean {
  if (process.platform === "win32")
    return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}/.test(path);
  return isAbsolute(path);
}

/** Add any Git working tree containing `abs` or its real target; return `real`, or `null` if unreadable. */
function workingTreesOf(abs: string, into: Set<string>): string | null {
  const direct = treeAbove(abs);
  if (direct !== null) into.add(direct);
  try {
    const real = realpathSync(abs);
    const resolved = treeAbove(real);
    if (resolved !== null) into.add(resolved);
    return real;
  } catch (error) {
    swallow(error, "the checkout boundary path could not be resolved");
    return null;
  }
}

/** Target of a `.git` file's `gitdir:` line, resolved relative to that file; `null` otherwise. */
function readGitPointer(file: string): string | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) return null;
    const pointer = /^gitdir: (.+)$/m
      .exec(readFileSync(file, "utf8"))?.[1]
      ?.trim();
    return pointer ? resolve(dirname(file), pointer) : null;
  } catch (error) {
    swallow(error, "the gitdir pointer file could not be read");
    return null;
  }
}

/** Non-empty trimmed text of a regular file, or `null`. */
function readTrimmedFile(file: string): string | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) return null;
    const text = readFileSync(file, "utf8").trim();
    return text === "" ? null : text;
  } catch (error) {
    swallow(error, "the git metadata file could not be read");
    return null;
  }
}

/** Whether `dir` looks like a Git directory (bare repo, `.git`, or worktree gitdir). */
function looksLikeGitDir(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    return (
      existsSync(join(dir, "objects")) || existsSync(join(dir, "commondir"))
    );
  } catch (error) {
    swallow(error, "the git directory could not be inspected");
    return false;
  }
}

function visitGitPath(
  target: string,
  requireBoundary: boolean,
  boundaries: Set<string>,
  visited: Set<string>,
  depth: number,
): void {
  if (!isFullPath(target)) {
    if (requireBoundary) boundaries.add(target);
    return;
  }
  const abs = resolve(target);
  if (visited.has(abs) || depth > MAX_HOPS) return;
  visited.add(abs);
  const before = boundaries.size;
  const real = workingTreesOf(abs, boundaries);
  if (real === null) {
    // Keep an unreadable explicit boundary so credentialLaunch fails closed.
    if (requireBoundary) boundaries.add(abs);
    return;
  }
  visited.add(real);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(real);
  } catch (error) {
    swallow(error, "the checkout boundary could not be stated");
    if (requireBoundary) boundaries.add(abs);
    return;
  }
  if (stat.isFile()) {
    const pointed = readGitPointer(real);
    if (pointed !== null)
      visitGitPath(pointed, false, boundaries, visited, depth + 1);
    if (requireBoundary && boundaries.size === before) boundaries.add(real);
    return;
  }
  if (!stat.isDirectory()) {
    if (requireBoundary && boundaries.size === before) boundaries.add(real);
    return;
  }
  const nestedDotGit = join(real, ".git");
  if (existsSync(nestedDotGit))
    visitGitPath(nestedDotGit, false, boundaries, visited, depth + 1);
  if (treeAbove(real) === null && (requireBoundary || looksLikeGitDir(real)))
    boundaries.add(real);
  const common = readTrimmedFile(join(real, "commondir"));
  if (common !== null)
    visitGitPath(resolve(real, common), false, boundaries, visited, depth + 1);
  const linked = readTrimmedFile(join(real, "gitdir"));
  if (linked !== null) {
    const linkedPath = resolve(real, linked);
    if (existsSync(linkedPath))
      visitGitPath(linkedPath, false, boundaries, visited, depth + 1);
  }
}

/**
 * Expand checkout or Git-directory paths into the untrusted checkout
 * boundaries to exclude when resolving a credential command.
 */
export function checkoutBoundaries(paths: readonly string[]): string[] {
  const boundaries = new Set<string>();
  const visited = new Set<string>();
  for (const path of paths) visitGitPath(path, true, boundaries, visited, 0);
  return [...boundaries];
}

/**
 * Untrusted checkout boundaries around the launch directory `cwd`: any Git
 * working tree containing it (and any linked main checkout), or none outside a
 * Git working tree. When `cwd` cannot be resolved, returns `cwd` itself so
 * credential resolution fails closed.
 */
export function launchCheckouts(cwd: string = process.cwd()): string[] {
  const trees = new Set<string>();
  const real = workingTreesOf(cwd, trees);
  if (real === null) return [resolve(cwd)];
  if (trees.size === 0) return [];
  const visited = new Set<string>();
  for (const tree of [...trees])
    visitGitPath(join(tree, ".git"), false, trees, visited, 0);
  return [...trees];
}

/** Checkout boundaries of a study: its target repository and every local catalog. */
export function studyCheckouts(study: {
  git_dir: string;
  catalogs: readonly { gitDir: string }[];
}): string[] {
  return checkoutBoundaries([
    study.git_dir,
    ...study.catalogs.map(({ gitDir }) => gitDir),
  ]);
}

/** All checkout boundaries excluded for a judge session: explicit run boundaries plus any launch checkout. */
export function judgeCheckouts(
  explicit: readonly string[] = [],
  cwd: string = process.cwd(),
): string[] {
  return checkoutBoundaries([...explicit, ...launchCheckouts(cwd)]);
}
