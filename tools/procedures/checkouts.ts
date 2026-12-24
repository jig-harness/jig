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
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { swallow } from "../../plugin/shared/errors.ts";
import { failed, ok, type Outcome } from "../../plugin/shared/outcome.ts";
import { treeAbove } from "./grants.ts";
import { objectsDirectory } from "./history-git.ts";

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
  const text = readTrimmedFile(file);
  const pointer =
    text === null ? undefined : /^gitdir: (.+)$/m.exec(text)?.[1]?.trim();
  return pointer ? resolve(dirname(file), pointer) : null;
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

interface BoundarySearch {
  boundaries: Set<string>;
  gitDirs: Set<string>;
  visited: Set<string>;
}

function visitGitPath(
  target: string,
  requireBoundary: boolean,
  search: BoundarySearch,
  depth: number,
): void {
  const { boundaries, visited } = search;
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
  if (stat.isDirectory()) {
    visitGitDirectory(real, requireBoundary, search, depth + 1);
    return;
  }
  const pointed = stat.isFile() ? readGitPointer(real) : null;
  if (pointed !== null) visitGitPath(pointed, false, search, depth + 1);
  if (requireBoundary && boundaries.size === before) boundaries.add(real);
}

function visitGitDirectory(
  real: string,
  requireBoundary: boolean,
  search: BoundarySearch,
  depth: number,
): void {
  const { boundaries, gitDirs } = search;
  const nestedDotGit = join(real, ".git");
  if (existsSync(nestedDotGit))
    visitGitPath(nestedDotGit, false, search, depth);
  const metadata =
    existsSync(join(real, "objects")) || existsSync(join(real, "commondir"));
  if (metadata) gitDirs.add(real);
  if (treeAbove(real) === null && (requireBoundary || metadata))
    boundaries.add(real);
  const common = readTrimmedFile(join(real, "commondir"));
  if (common !== null)
    visitGitPath(resolve(real, common), false, search, depth);
  const linked = readTrimmedFile(join(real, "gitdir"));
  if (linked !== null) {
    const linkedPath = resolve(real, linked);
    if (existsSync(linkedPath)) visitGitPath(linkedPath, false, search, depth);
  }
}

/**
 * A directory without a verifiable checkout must be explicitly bare. Accept
 * the ordinary on-disk Git spelling, with no includes or per-worktree config
 * that could change the decision. Unfamiliar syntax leaves it unverified.
 */
function declaresBareRepository(dir: string): boolean {
  const config = readTrimmedFile(join(dir, "config"));
  if (config === null || /\\\r?\n/.test(config)) return false;
  const sections = config.split(/(?=^[ \t]*\[)/m);
  const [core, ...otherCore] = sections.filter((section) =>
    /^\s*\[core\]/i.test(section),
  );
  if (
    core === undefined ||
    otherCore.length > 0 ||
    sections.some((section) => /^\s*\[include(?:if)?(?=[.\s\]])/i.test(section))
  )
    return false;
  const [header, ...entries] = core.split(/\r?\n/);
  if (header?.trim().toLowerCase() !== "[core]") return false;
  if (
    entries.some((line) => /^\s*worktree\b/i.test(line)) ||
    /^\s*worktreeconfig\b/im.test(config)
  )
    return false;
  const [bare, ...otherBare] = entries.filter((line) =>
    /^\s*bare\b/i.test(line),
  );
  return (
    bare !== undefined &&
    otherBare.length === 0 &&
    /^\s*bare\s*=\s*true\s*$/i.test(bare)
  );
}

/** The Git directory a known checkout actually points to. */
function checkoutGitDir(tree: string): string | null {
  const dotGit = join(tree, ".git");
  if (!existsSync(dotGit)) return null;
  try {
    return realpathSync(readGitPointer(dotGit) ?? dotGit);
  } catch (error) {
    swallow(error, "the checkout's Git directory could not be verified");
    return null;
  }
}

/** Verify both ways that a registered checkout belongs to the common Git directory. */
function registeredWorktree(commonDir: string, admin: string): string | null {
  const gitdir = readTrimmedFile(join(admin, "gitdir"));
  const common = readTrimmedFile(join(admin, "commondir"));
  if (gitdir === null || common === null) return null;
  if (realpathSync(resolve(admin, common)) !== commonDir) return null;
  const gitfile = resolve(admin, gitdir);
  if (basename(gitfile) !== ".git") return null;
  const tree = realpathSync(dirname(gitfile));
  return checkoutGitDir(tree) === admin ? tree : null;
}

/** A missing registry means no linked worktrees. An unreadable entry leaves the boundary unknown. */
function addRegisteredWorktrees(dir: string, boundaries: Set<string>): boolean {
  const registry = join(dir, "worktrees");
  try {
    const stat = lstatSync(registry, { throwIfNoEntry: false });
    if (stat === undefined) return true;
    if (!stat.isDirectory()) return false;
    for (const entry of readdirSync(registry, { withFileTypes: true })) {
      if (!entry.isDirectory()) return false;
      const tree = registeredWorktree(dir, join(registry, entry.name));
      if (tree === null) return false;
      boundaries.add(tree);
    }
    return true;
  } catch (error) {
    swallow(error, "the registered Git worktrees could not be verified");
    return false;
  }
}

function unverifiedCheckout(): Outcome<never, "unverified-checkout"> {
  return failed(
    "unverified-checkout",
    "the credential command could not verify a checkout boundary",
  );
}

function visitCheckoutPaths(paths: readonly string[], search: BoundarySearch) {
  for (const path of paths) {
    if (isFullPath(path)) visitGitPath(path, true, search, 0);
    else search.boundaries.add(path);
  }
}

/** Expand checkout paths before trusting any executable location. */
export function checkoutBoundaries(
  paths: readonly string[],
  launchPaths: readonly string[] = [],
): Outcome<string[], "unverified-checkout"> {
  const search: BoundarySearch = {
    boundaries: new Set(),
    gitDirs: new Set(),
    visited: new Set(),
  };
  visitCheckoutPaths(paths, search);
  // Include the repository that history reads, even through a `.git` file or
  // `commondir` that the bounded search above does not follow.
  for (const path of paths) {
    const objects = isFullPath(path) ? objectsDirectory(path) : null;
    if (objects?.ok) visitGitPath(dirname(objects.value), true, search, 0);
  }
  for (const dir of search.gitDirs) {
    if (!addRegisteredWorktrees(dir, search.boundaries))
      return unverifiedCheckout();
  }
  // The launch checkout contributes its own boundary and metadata.
  visitCheckoutPaths(launchPaths, search);
  const boundaries = [...search.boundaries];
  const attached = new Set(boundaries.map(checkoutGitDir));
  for (const dir of search.gitDirs) {
    if (!attached.has(dir) && !declaresBareRepository(dir))
      return unverifiedCheckout();
  }
  return ok(boundaries);
}

/**
 * Git working trees around the launch directory. Outside Git there is no
 * launch checkout. Preserve an unreadable cwd for fail-closed handling.
 */
export function launchCheckouts(cwd: string = process.cwd()): string[] {
  const trees = new Set<string>();
  const real = workingTreesOf(cwd, trees);
  return real === null ? [resolve(cwd)] : [...trees];
}

/** Git paths of a study's target repository and local catalogs. */
export function studyCheckouts(study: {
  git_dir: string;
  catalogs: readonly { gitDir: string }[];
}): string[] {
  return [study.git_dir, ...study.catalogs.map(({ gitDir }) => gitDir)];
}

/** All checkout boundaries excluded for a judge session. */
export function judgeCheckouts(
  explicit: readonly string[] = [],
  cwd: string = process.cwd(),
): Outcome<string[], "unverified-checkout"> {
  return checkoutBoundaries(explicit, launchCheckouts(cwd));
}
