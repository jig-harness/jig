// Scope: the inputs a package's build, typecheck and replay may read. The
// cache key and the input digest hold a package's own directory and the
// directories of the workspace packages it declares (and theirs). A file read
// from anywhere else changes the result without changing the key, so a stale
// result would pass; these functions name such a file. Pure.
import { posix, relative, resolve } from "node:path";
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
 * The bundler's input paths as paths relative to `root`. It names them
 * relative to the directory it ran in, which is not always the root.
 */
export function rootRelative(
  root: string,
  inputs: string[],
  cwd = process.cwd(),
): string[] {
  return inputs.map((input) => relative(root, resolve(cwd, input)));
}

/** A path with forward slashes and no `.` or `..` parts. */
const clean = (path: string): string =>
  posix.normalize(path.replaceAll("\\", "/"));

/**
 * The files (paths relative to the repository root) that are not under one of
 * `dirs`. A path that climbs out of the root is outside too.
 */
export function outsideInputs(files: string[], dirs: string[]): string[] {
  return files
    .map(clean)
    .filter((f) => !dirs.some((d) => f.startsWith(`${d}/`)))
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
        `${what} reads ${outside.join(", ")}, outside ${dirs.join(", ")}; the cache key and the digest do not hold those files (declare the workspace dependency, or move the file inside the package)`,
      ]
    : [];
}
