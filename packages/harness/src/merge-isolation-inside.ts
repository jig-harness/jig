// The compiled harness enters the same namespace as a managed agent. The
// parent supplies its actual namespace so a probe must establish the boundary.
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { reachSocket } from "./model-gateway.ts";
import { isAbsolute, sep } from "node:path";

export const MERGE_ISOLATION_INSIDE = "merge-isolation-inside";

export function mergeReachable(args: readonly string[]) {
  const [outside, origin, ...paths] = args;
  const address = origin && URL.parse(origin);
  if (
    !outside ||
    !address ||
    paths.length !== 3 ||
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

export function mergeMountExposes(
  declared: string | undefined,
  sources: readonly string[],
): boolean {
  if (declared === undefined) return false;
  const paths: unknown = JSON.parse(declared);
  if (
    !Array.isArray(paths) ||
    paths.length !== 3 ||
    paths.some((path) => typeof path !== "string" || !isAbsolute(path))
  )
    return true;
  const hidden = paths.map((path) => realpathSync(path));
  return sources
    .map((source) => realpathSync(source))
    .some((source) =>
      hidden.some((path) => contains(source, path) || contains(path, source)),
    );
}
