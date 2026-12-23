import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { isMapping } from "../../../../../../plugin/shared/config-layers.ts";
import { JigError } from "../../../../../../plugin/shared/errors.ts";
import { load } from "../../../../../../plugin/shared/yaml.ts";

function unreadable(path: string, error: unknown): JigError {
  return new JigError(
    "git-failed",
    `cannot read workspace input ${path}: ${
      error instanceof Error ? error.message : String(error)
    }`,
    { cause: error },
  );
}

function trackedFile(
  root: string,
  path: string,
  tracked: ReadonlySet<string>,
): string | null {
  if (!tracked.has(path)) return null;
  const absolute = join(root, path);
  try {
    const resolved = realpathSync(absolute);
    if (!tracked.has(relative(root, resolved).split(sep).join("/")))
      throw new JigError(
        "git-failed",
        `workspace input ${path} must resolve to a tracked repository file`,
      );
    if (!lstatSync(resolved).isFile())
      throw new JigError(
        "git-failed",
        `workspace input ${path} is not a regular file`,
      );
    return readFileSync(resolved, "utf8");
  } catch (error) {
    if (error instanceof JigError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // A removed declaration is absent; a symlink with no target is unreadable.
      try {
        lstatSync(absolute);
      } catch (inspect) {
        if ((inspect as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw unreadable(path, inspect);
      }
    }
    throw unreadable(path, error);
  }
}

function stringPatterns(value: unknown, path: string, field: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  )
    throw new JigError(
      "config-invalid",
      `${path} ${field} must be an array of strings`,
    );
  return value;
}

function pnpmPatterns(
  root: string,
  dir: string,
  tracked: ReadonlySet<string>,
): string[] {
  const path = posix.join(dir, "pnpm-workspace.yaml");
  const content = trackedFile(root, path, tracked);
  if (content === null) return [];
  let workspace: unknown;
  try {
    workspace = load(content);
  } catch (error) {
    throw new JigError("config-invalid", `cannot parse ${path}`, {
      cause: error,
    });
  }
  if (workspace === undefined) return [];
  if (!isMapping(workspace))
    throw new JigError(
      "config-invalid",
      `${path} must be a mapping of pnpm workspace settings`,
    );
  if (workspace.packages === undefined) return [];
  return stringPatterns(workspace.packages, path, "packages");
}

function packagePatterns(
  root: string,
  dir: string,
  tracked: ReadonlySet<string>,
): string[] {
  const path = posix.join(dir, "package.json");
  const content = trackedFile(root, path, tracked);
  if (content === null) return [];
  let manifest: unknown;
  try {
    manifest = JSON.parse(content);
  } catch (error) {
    throw new JigError(
      "config-invalid",
      `cannot parse ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isMapping(manifest)) return [];
  if (manifest.workspaces === undefined) return [];
  const workspaces = Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : isMapping(manifest.workspaces)
      ? manifest.workspaces.packages
      : undefined;
  if (workspaces === undefined)
    throw new JigError(
      "config-invalid",
      `${path} workspaces must be an array of strings or an object with a packages array`,
    );
  return stringPatterns(workspaces, path, "workspaces");
}

export function workspacePatterns(
  root: string,
  dir: string,
  tracked: ReadonlySet<string>,
  lockfile: string,
): string[] {
  return lockfile === "pnpm-lock.yaml"
    ? pnpmPatterns(root, dir, tracked)
    : packagePatterns(root, dir, tracked);
}

function segmentMatches(pattern: string, part: string): boolean {
  if (part.startsWith(".") && !pattern.startsWith(".")) return false;
  return new Bun.Glob(pattern).match(part);
}

function matchesExplicitHiddenPath(relative: string, pattern: string): boolean {
  const patternParts = pattern
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  const pathParts = relative
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  const memo = new Map<string, boolean>();
  const match = (i: number, j: number): boolean => {
    const key = `${i}:${j}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (i === patternParts.length) result = j === pathParts.length;
    else {
      const p = patternParts[i] as string;
      if (p === "**") {
        result =
          match(i + 1, j) ||
          (j < pathParts.length &&
            !(pathParts[j] as string).startsWith(".") &&
            match(i, j + 1));
      } else if (j >= pathParts.length) result = false;
      else
        result =
          segmentMatches(p, pathParts[j] as string) && match(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

const MAX_SYMLINK_DEPTH = 40;

function normalizeTail(
  resolved: readonly string[],
  rest: readonly string[],
): string | null {
  const path = [...resolved];
  for (const part of rest) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (path.length === 0) return null;
      path.pop();
      continue;
    }
    path.push(part);
  }
  return path.join("/");
}

interface SymlinkWalk {
  root: string;
  start: string;
  maxDepth: number;
  targets: Set<string>;
  seen: Set<string>;
  resolved: string[];
  rest: string[];
  links: number;
}

type WalkStep = "continue" | "stop";

function lstatKind(
  root: string,
  path: string,
): "missing" | "symlink" | "other" {
  try {
    return lstatSync(join(root, path)).isSymbolicLink() ? "symlink" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw unreadable(path, error);
  }
}

function readSymlink(root: string, path: string): string | null {
  try {
    return readlinkSync(join(root, path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw unreadable(path, error);
  }
}

function stepPart(walk: SymlinkWalk): WalkStep {
  const part = walk.rest.shift() as string;
  if (part === "" || part === ".") return "continue";
  if (part === "..") return popPart(walk);
  return visitPart(walk, part);
}

function popPart(walk: SymlinkWalk): WalkStep {
  if (walk.resolved.length === 0) return "stop";
  walk.resolved.pop();
  return "continue";
}

function visitPart(walk: SymlinkWalk, part: string): WalkStep {
  walk.resolved.push(part);
  const current = walk.resolved.join("/");
  const kind = lstatKind(walk.root, current);
  if (kind === "missing") return recordUnresolved(walk);
  if (kind === "other") return recordExisting(walk, current);
  return visitLink(walk, current);
}

function recordUnresolved(walk: SymlinkWalk): WalkStep {
  // Keep the unresolved tail when a target or parent directory was deleted.
  const finalPath = normalizeTail(walk.resolved, walk.rest);
  if (finalPath !== null && finalPath !== "" && finalPath !== walk.start)
    walk.targets.add(finalPath);
  return "stop";
}

function recordExisting(walk: SymlinkWalk, current: string): WalkStep {
  if (walk.rest.length === 0 && current !== walk.start)
    walk.targets.add(current);
  return "continue";
}

function visitLink(walk: SymlinkWalk, current: string): WalkStep {
  if (current !== walk.start) walk.targets.add(current);
  const state = `${current}\0${walk.rest.join("/")}`;
  if (walk.seen.has(state) || walk.links >= walk.maxDepth) return "stop";
  walk.seen.add(state);
  walk.links += 1;
  const target = readSymlink(walk.root, current);
  if (target === null) return "stop";
  walk.resolved.pop();
  return queueTarget(walk, target);
}

function queueTarget(walk: SymlinkWalk, target: string): WalkStep {
  if (!isAbsolute(target)) {
    walk.rest.unshift(...target.replaceAll("\\", "/").split("/"));
    return "continue";
  }
  const inside = relative(walk.root, target).replaceAll("\\", "/");
  if (inside === "" || inside === "..") return "stop";
  if (inside.startsWith("../") || isAbsolute(inside)) return "stop";
  walk.resolved = [];
  walk.rest.unshift(...inside.split("/"));
  return "continue";
}

function resolveSymlinkTargets(
  root: string,
  start: string,
  maxDepth = MAX_SYMLINK_DEPTH,
): string[] {
  if (lstatKind(root, start) !== "symlink") return [];
  const dir = posix.dirname(start);
  const walk: SymlinkWalk = {
    root,
    start,
    maxDepth,
    targets: new Set<string>(),
    seen: new Set<string>(),
    resolved: dir === "." ? [] : dir.split("/"),
    rest: [posix.basename(start)],
    links: 0,
  };
  while (walk.rest.length > 0) {
    if (stepPart(walk) === "stop") break;
  }
  return [...walk.targets];
}

export function workspaceDeclarationTargets(
  root: string,
  tracked: readonly string[],
  declarations: readonly string[],
): Map<string, string[]> {
  const targets = new Map<string, string[]>();
  for (const path of tracked) {
    if (!declarations.includes(posix.basename(path))) continue;
    for (const target of resolveSymlinkTargets(root, path)) {
      const owners = targets.get(target) ?? [];
      owners.push(path);
      targets.set(target, owners);
    }
  }
  return targets;
}

function matchesMember(
  dir: string,
  relative: string,
  pattern: string,
  held: ReadonlySet<string>,
  pnpm: boolean,
): boolean {
  const normalized = posix.normalize(pattern).replace(/\/$/, "");
  const manifest = posix.join(relative, "package.json");
  if (!held.has(posix.join(dir, manifest))) return false;
  if (!new Bun.Glob(`${normalized}/package.json`).match(manifest)) return false;
  if (pnpm && relative.split("/").some((part) => part.startsWith(".")))
    return matchesExplicitHiddenPath(relative, normalized);
  return true;
}

export function workspaceOwner(
  root: string,
  member: string,
  tracked: ReadonlySet<string>,
  lockfileIn: (dir: string) => string | undefined,
  held: ReadonlySet<string> = tracked,
): string | null {
  let dir = posix.dirname(member);
  while (dir !== member) {
    const lockfile = lockfileIn(dir);
    if (lockfile !== undefined) {
      const relative = posix.relative(dir, member);
      const entries = workspacePatterns(root, dir, tracked, lockfile);
      const matches = (pattern: string) =>
        matchesMember(
          dir,
          relative,
          pattern,
          held,
          lockfile === "pnpm-lock.yaml",
        );
      if (
        entries.some((p) => !p.startsWith("!") && matches(p)) &&
        !entries.some((p) => p.startsWith("!") && matches(p.slice(1)))
      )
        return dir;
    }
    if (dir === ".") break;
    dir = posix.dirname(dir);
  }
  return null;
}
