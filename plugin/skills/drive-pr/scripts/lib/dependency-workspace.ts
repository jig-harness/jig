import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { isMapping } from "../../../../shared/config-layers.ts";
import { JigError } from "../../../../shared/errors.ts";
import { load } from "../../../../shared/yaml.ts";

function trackedFile(
  root: string,
  path: string,
  tracked: Set<string>,
): string | null {
  if (!tracked.has(path)) return null;
  const absolute = join(root, path);
  try {
    if (!lstatSync(absolute).isFile() || realpathSync(absolute) !== absolute)
      return null;
    return readFileSync(absolute, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new JigError(
      "git-failed",
      `cannot read workspace input ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      {
        cause: error,
      },
    );
  }
}

function patterns(
  root: string,
  dir: string,
  tracked: Set<string>,
  lockfile: string,
): string[] {
  const packagePath = posix.join(dir, "package.json");
  const workspacePath = posix.join(dir, "pnpm-workspace.yaml");
  if (lockfile === "pnpm-lock.yaml") {
    const content = trackedFile(root, workspacePath, tracked);
    if (content === null) return [];
    let workspace: unknown;
    try {
      workspace = load(content);
    } catch (error) {
      throw new JigError("config-invalid", `cannot parse ${workspacePath}`, {
        cause: error,
      });
    }
    if (!isMapping(workspace) || workspace.packages === undefined) return [];
    if (
      !Array.isArray(workspace.packages) ||
      !workspace.packages.every((entry) => typeof entry === "string")
    )
      throw new JigError(
        "config-invalid",
        `${workspacePath} packages must be an array of strings`,
      );
    return workspace.packages;
  }
  const content = trackedFile(root, packagePath, tracked);
  if (content === null) return [];
  let manifest: unknown;
  try {
    manifest = JSON.parse(content);
  } catch (error) {
    throw new JigError(
      "config-invalid",
      `cannot parse ${packagePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (!isMapping(manifest)) return [];
  const workspaces = Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : isMapping(manifest.workspaces)
      ? manifest.workspaces.packages
      : undefined;
  if (workspaces === undefined) return [];
  if (
    !Array.isArray(workspaces) ||
    !workspaces.every((p) => typeof p === "string")
  )
    throw new JigError(
      "config-invalid",
      `${packagePath} workspaces must be an array of strings`,
    );
  return workspaces;
}

function matchesMember(
  root: string,
  relative: string,
  pattern: string,
  pnpm: boolean,
): boolean {
  const normalized = posix.normalize(pattern).replace(/\/$/, "");
  const manifest = posix.join(relative, "package.json");
  const glob = new Bun.Glob(`${normalized}/package.json`);
  if (!glob.match(manifest)) return false;
  if (!pnpm || !relative.split("/").some((part) => part.startsWith(".")))
    return true;

  // Bun's filesystem glob skips implicit dot-directory matches.
  const files = glob.scanSync({
    cwd: root,
    dot: false,
  });
  for (const file of files) {
    if (file.split(sep).join("/") === manifest) return true;
  }
  return false;
}

export function workspaceOwner(
  root: string,
  member: string,
  tracked: Set<string>,
  lockfileIn: (dir: string) => string | undefined,
): string | null {
  let dir = posix.dirname(member);
  while (dir !== member) {
    const lockfile = lockfileIn(dir);
    if (lockfile !== undefined) {
      const relative = posix.relative(dir, member);
      const entries = patterns(root, dir, tracked, lockfile);
      const matches = (pattern: string) =>
        matchesMember(
          join(root, dir),
          relative,
          pattern,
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
