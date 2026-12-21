// The compiled harness enters the same namespace as a managed agent. The
// parent supplies its actual namespace so a probe must establish the boundary.
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { reachSocket } from "./model-gateway.ts";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

export const MERGE_ISOLATION_INSIDE = "merge-isolation-inside";

export function mergeReachable(args: readonly string[]) {
  const [outside, origin, ...paths] = args;
  const address = origin && URL.parse(origin);
  if (
    !outside ||
    !address ||
    paths.length > 3 ||
    readlinkSync("/proc/self/ns/net") === outside ||
    paths.some(existsSync)
  )
    return true;
  return reachSocket(
    address.hostname.replace(/^\[|\]$/g, ""),
    Number(address.port || 443),
  );
}

// Check the very mount sources the managed harness is about to pass to bwrap.
function contains(root: string, entry: string) {
  return (
    entry === root || entry.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

/** A quota profile can be missing. Resolve its existing parents before
 * comparing it to the mounts, including when a parent is a symlink. */
function resolveMissing(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "EACCES" && code !== "ENOTDIR")
      throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(resolveMissing(parent), basename(path));
  }
}

export function mergeMountExposes(
  declared: string | undefined,
  sources: readonly string[],
  allowMissing = false,
): boolean {
  if (declared === undefined) return false;
  const paths: unknown = JSON.parse(declared);
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.some((path) => typeof path !== "string" || !isAbsolute(path))
  )
    return true;
  const hidden = paths.map((path) =>
    allowMissing ? resolveMissing(path) : realpathSync(path),
  );
  return sources
    .map((source) => realpathSync(source))
    .some((source) =>
      hidden.some((path) => contains(source, path) || contains(path, source)),
    );
}

/** What a managed mount would show that no agent may see. A private file may
 * be missing now and appear later, so a missing one is compared by where it
 * would be. */
export function exposedPrivate(
  env: Readonly<Record<string, string | undefined>>,
  sources: readonly string[],
): string | undefined {
  if (mergeMountExposes(env.JIG_MERGE_PRIVATE_PATHS, sources, true))
    return "the publisher's private files";
  if (mergeMountExposes(env.JIG_QUOTA_PRIVATE_PATHS, sources, true))
    return "the host's quota profile";
  return undefined;
}
