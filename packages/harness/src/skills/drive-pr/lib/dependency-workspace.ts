import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative } from "node:path";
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
    if (!statSync(absolute).isFile())
      throw new JigError(
        "git-failed",
        `workspace input ${path} is not a regular file`,
      );
    return readFileSync(absolute, "utf8");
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

function patterns(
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

function pathMatches(relative: string, pattern: string): boolean {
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

function resolveSymlinkTargets(
  root: string,
  start: string,
  maxDepth = MAX_SYMLINK_DEPTH,
): string[] {
  let initial: ReturnType<typeof lstatSync>;
  try {
    initial = lstatSync(join(root, start));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw unreadable(start, error);
  }
  if (!initial.isSymbolicLink()) return [];

  const targets = new Set<string>();
  const seen = new Set<string>();
  const dir = posix.dirname(start);
  let resolved = dir === "." ? [] : dir.split("/");
  const rest = [posix.basename(start)];
  let links = 0;

  while (rest.length > 0) {
    const part = rest.shift() as string;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (resolved.length === 0) return [...targets];
      resolved.pop();
      continue;
    }
    resolved.push(part);
    const current = resolved.join("/");
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(join(root, current));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Keep the unresolved tail when a target or parent directory was deleted.
        const finalPath = normalizeTail(resolved, rest);
        if (finalPath !== null && finalPath !== "" && finalPath !== start)
          targets.add(finalPath);
        return [...targets];
      }
      throw unreadable(current, error);
    }
    if (!stat.isSymbolicLink()) {
      if (rest.length === 0 && current !== start) targets.add(current);
      continue;
    }
    if (current !== start) targets.add(current);
    const state = `${current}\0${rest.join("/")}`;
    if (seen.has(state) || links >= maxDepth) return [...targets];
    seen.add(state);
    links += 1;
    let target: string;
    try {
      target = readlinkSync(join(root, current));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return [...targets];
      throw unreadable(current, error);
    }
    resolved.pop();
    if (isAbsolute(target)) {
      const inside = relative(root, target).replaceAll("\\", "/");
      if (
        inside === "" ||
        inside === ".." ||
        inside.startsWith("../") ||
        isAbsolute(inside)
      )
        return [...targets];
      resolved = [];
      rest.unshift(...inside.split("/"));
    } else {
      rest.unshift(...target.replaceAll("\\", "/").split("/"));
    }
  }
  return [...targets];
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
): boolean {
  const normalized = posix.normalize(pattern).replace(/\/$/, "");
  if (!pathMatches(relative, normalized)) return false;
  return held.has(posix.join(dir, relative, "package.json"));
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
      const entries = patterns(root, dir, tracked, lockfile);
      const matches = (pattern: string) =>
        matchesMember(dir, relative, pattern, held);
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
