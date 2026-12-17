// Scope: the inputs a package's build, typecheck and replay may read. The
// cache key and the input digest hold a package's own directory and the
// directories of the workspace packages it declares (and theirs). A file read
// from anywhere else changes the result without changing the key, so a stale
// result would pass; these functions name such a file. A registry package
// under `node_modules` is held by `bun.lock`, which the key holds, so it is
// allowed when the package (or a workspace dependency it bundles) declares
// its name, or when `bun.lock` records it beneath a declared one. Pure.
import * as nodePath from "node:path";
import { posix } from "node:path";
import { isRecord } from "../../lib/record.ts";
import type { PackageInfo } from "./boundaries.ts";

/** A package's own directory and those of its declared workspace dependencies, transitively. */
export function allowedDirs(
  packages: PackageInfo[],
  name: string,
): string[] | undefined {
  const dirs = new Set<string>();
  const seen = new Set<string>();
  const visit = (pkgName: string): boolean => {
    const pkg = packages.find((p) => p.name === pkgName);
    if (!pkg) return false;
    if (seen.has(pkgName)) return true;
    seen.add(pkgName);
    dirs.add(pkg.dir);
    return pkg.deps.every(visit);
  };
  return visit(name) ? [...dirs].sort() : undefined;
}

/**
 * The bundler's input paths as paths relative to `root`, with forward
 * slashes on every platform (the boundary map and the evidence use them). The
 * bundler names them relative to the directory it ran in, which is not always
 * the root. `flavor` is the path module of the platform the paths came from.
 */
export function rootRelative(
  root: string,
  inputs: string[],
  cwd = process.cwd(),
  flavor: Pick<typeof nodePath, "relative" | "resolve"> = nodePath,
): string[] {
  return inputs.map((input) =>
    flavor.relative(root, flavor.resolve(cwd, input)).replaceAll("\\", "/"),
  );
}

/** A path with forward slashes and no `.` or `..` parts. */
const clean = (path: string): string =>
  posix.normalize(path.replaceAll("\\", "/"));

/** The registry packages a package may bundle: its own declared ones and its workspace dependencies', and what `bun.lock` records beneath them. */
export function declaredNpm(
  packages: PackageInfo[],
  name: string,
  lock: string,
): Set<string> {
  const allowed = new Set(allowedDirs(packages, name) ?? []);
  const names = packages
    .filter((p) => allowed.has(p.dir))
    .flatMap((p) => p.npmDeps);
  return lockClosure(lock, names);
}

/** The package entries of a `bun.lock`. A lockfile that does not parse throws: it is never read as empty. */
function lockEntries(lock: string): Record<string, unknown> {
  const doc: unknown = Bun.JSONC.parse(lock);
  const packages = isRecord(doc) ? doc.packages : undefined;
  return isRecord(packages) ? packages : {};
}

/** The names, and the names they need, as `bun.lock` records them (every version of a name counts). */
function lockClosure(lock: string, names: string[]): Set<string> {
  const entries = Object.entries(lockEntries(lock));
  const needs = (name: string): string[] =>
    entries
      .filter(([key]) => key === name || key.endsWith(`/${name}`))
      .flatMap(([, entry]) => lockDependencies(entry));
  const closure = new Set<string>();
  const queue = [...names];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (closure.has(name)) continue;
    closure.add(name);
    queue.push(...needs(name));
  }
  return closure;
}

/** The dependency names in one `bun.lock` package entry. */
function lockDependencies(entry: unknown): string[] {
  const meta = Array.isArray(entry) ? entry[2] : undefined;
  if (!isRecord(meta)) return [];
  return ["dependencies", "optionalDependencies", "peerDependencies"].flatMap(
    (field) => {
      const group = meta[field];
      return isRecord(group) ? Object.keys(group) : [];
    },
  );
}

const NODE_MODULE = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//;

/**
 * The files (paths relative to the repository root) that are not under one of
 * `dirs`. A path that climbs out of the root is outside too.
 */
export function outsideInputs(
  files: string[],
  dirs: string[],
  npm: Set<string> = new Set(),
): string[] {
  return files
    .map(clean)
    .filter((f) => !dirs.some((d) => f.startsWith(`${d}/`)))
    .filter((f) => !npm.has(NODE_MODULE.exec(f)?.[1] ?? ""))
    .sort();
}

/** The text a failed input check reports. */
export function outsideProblem(
  what: string,
  outside: string[],
  dirs: string[],
): string[] {
  return outside.length
    ? [
        `${what} reads ${outside.join(", ")}, outside ${dirs.join(", ")}; the cache key and the digest do not hold those files (declare the workspace or registry dependency in the package manifest, or move the file inside the package)`,
      ]
    : [];
}
