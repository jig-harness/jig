// Scope: the inputs a package's build, typecheck and replay may read. The
// cache key and the input digest hold a package's own directory and the
// directories of the workspace packages it declares (and theirs). A file read
// from anywhere else changes the result without changing the key, so a stale
// result would pass; these functions name such a file. A registry package
// under `node_modules` is held by `bun.lock`, which the key holds, so it is
// allowed when the package (or a workspace dependency it bundles) declares
// its name, or when `bun.lock` records it beneath a declared one. Pure.
import { existsSync, readFileSync } from "node:fs";
import * as nodePath from "node:path";
import { posix } from "node:path";
import { repoFiles } from "../../lib/files.ts";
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
    for (const source of pkg.bundledSources ?? []) dirs.add(source);
    return pkg.deps.every(visit);
  };
  return visit(name) ? [...dirs].sort() : undefined;
}

/** The attribute a bundler appends to a file imported as text (`with { type: 'text' }`). */
const IMPORT_ATTRIBUTE = / with \{ type: '[a-z]+' \}$/;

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
    flavor
      .relative(root, flavor.resolve(cwd, input.replace(IMPORT_ATTRIBUTE, "")))
      .replaceAll("\\", "/"),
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

/** A lockfile key's package segments: `tsx/esbuild` nests esbuild in tsx; `@s/scoped` is one package. */
function keySegments(key: string): string[] {
  const parts = key.split("/");
  const segments: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string;
    if (part.startsWith("@") && i + 1 < parts.length) {
      segments.push(`${part}/${parts[i + 1]}`);
      i++;
    } else segments.push(part);
  }
  return segments;
}

/** The lockfile key a dependency name resolves to from `from`: nested first, then each parent, then the root. */
function resolveKey(
  keys: Set<string>,
  from: string[],
  name: string,
): string | undefined {
  for (let i = from.length; i >= 0; i--) {
    const key = [...from.slice(0, i), name].join("/");
    if (keys.has(key)) return key;
  }
  return undefined;
}

/** The lockfile entries, and the entries they need, resolved from each importer, as `bun.lock` records them. */
export function lockClosure(lock: string, names: string[]): Set<string> {
  const entries = lockEntries(lock);
  const keys = new Set(Object.keys(entries));
  const closure = new Set<string>();
  const queue: string[] = [];
  for (const name of names) {
    const key = resolveKey(keys, [], name);
    if (key !== undefined) queue.push(key);
  }
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
    if (closure.has(key)) continue;
    closure.add(key);
    const from = keySegments(key);
    for (const dep of lockDependencies(entries[key])) {
      const next = resolveKey(keys, from, dep);
      if (next !== undefined) queue.push(next);
    }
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

function nodeModuleParts(path: string): string[] | undefined {
  const parts = clean(path).split("/");
  return parts[0] === "node_modules" ? parts : undefined;
}

function pathSegment(
  parts: string[],
  i: number,
): { name: string; next: number } | undefined {
  const part = parts[i];
  if (part === undefined || part === "") return undefined;
  if (!part.startsWith("@")) return { name: part, next: i + 1 };
  const scope = parts[i + 1];
  return scope === undefined
    ? undefined
    : { name: `${part}/${scope}`, next: i + 2 };
}

/** The lockfile key of a path under the checkout's own `node_modules`, with its nested package instances, or undefined elsewhere. */
export function lockKey(path: string): string | undefined {
  const parts = nodeModuleParts(path);
  if (parts === undefined) return undefined;
  const segments: string[] = [];
  let i = 1;
  while (i < parts.length) {
    const segment = pathSegment(parts, i);
    if (segment === undefined) return undefined;
    segments.push(segment.name);
    i = segment.next;
    if (i >= parts.length) return undefined;
    if (parts[i] === "node_modules") {
      i++;
      continue;
    }
    return segments.join("/");
  }
  return undefined;
}

/**
 * The files (paths relative to the repository root) that are not under one of
 * `dirs` or in a declared registry package, and the files inside `dirs` whose
 * content the cache key and the input digest do not hold. A path that climbs
 * out of the root is outside too.
 */
export function outsideInputs(
  files: string[],
  dirs: string[],
  npm: Set<string> = new Set(),
  hashed: (path: string) => boolean = () => true,
): string[] {
  return files
    .map(clean)
    .filter((f) => {
      const key = lockKey(f);
      if (key !== undefined && npm.has(key)) return false;
      if (!dirs.some((d) => f.startsWith(`${d}/`))) return true;
      return !hashed(f);
    })
    .sort();
}

/** The file a generator writes in `generated/`: a JSON list of its outputs there. */
export const OUTPUTS_MANIFEST = "outputs.json";

/** A generator's output list that cannot be trusted. */
class OutputsError extends Error {
  override name = "OutputsError";
}

/** A listed output's path under `generated`; one that leaves it throws. */
function generatedPath(generated: string, name: string): string {
  const listed = name.replaceAll("\\", "/");
  const path = posix.join(generated, listed);
  if (posix.isAbsolute(listed) || !path.startsWith(`${generated}/`))
    throw new OutputsError(
      `${generated}/${OUTPUTS_MANIFEST} lists ${name}, which is outside ${generated}/`,
    );
  return path;
}

/** The paths a generator says it wrote, under `dir`; none without its list. A list that is not JSON, or names a path outside `generated/`, throws. */
function generatorOutputs(root: string, dir: string): string[] {
  const generated = `${dir}/generated`;
  const manifest = nodePath.join(root, generated, OUTPUTS_MANIFEST);
  if (!existsSync(manifest)) return [];
  const listed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  if (!Array.isArray(listed)) return [];
  return [OUTPUTS_MANIFEST, ...listed]
    .filter((name): name is string => typeof name === "string")
    .map((name) => generatedPath(generated, name));
}

export const EVIDENCE_DIR = ".evidence";

/** Directories under a package that are outputs, not inputs. */
const OUTPUT_DIRS = [
  "node_modules",
  "dist",
  "generated",
  EVIDENCE_DIR,
  ".turbo",
];

/** The files of a package directory the input digest holds, sorted. */
export function inputFiles(dir: string): string[] {
  // As git lists them (tracked and untracked, not ignored): Turborepo's key
  // skips ignored files, so the digest must too.
  return repoFiles(dir)
    .filter((f) => !OUTPUT_DIRS.some((o) => f === o || f.startsWith(`${o}/`)))
    .sort();
}

/**
 * Whether a file's content is in the input digest, or a package's declared
 * generator task lists it among its outputs (the one output a task may read
 * unhashed). A listed output that git lists (tracked, or not ignored) is not
 * admitted: Turborepo's key would hold it and the digest would not.
 */
export function observedInput(
  root: string,
  packages: PackageInfo[],
  dirs: string[],
): (path: string) => boolean {
  const hashed = new Set<string>();
  const listed = new Set<string>();
  for (const dir of dirs) {
    for (const f of repoFiles(nodePath.join(root, dir))) {
      const full = `${dir}/${f}`;
      listed.add(full);
      if (!OUTPUT_DIRS.some((o) => f === o || f.startsWith(`${o}/`)))
        hashed.add(full);
    }
  }
  const generated = new Set(
    packages
      .filter((p) => dirs.includes(p.dir) && p.tasks.includes("generate"))
      .flatMap((p) => generatorOutputs(root, p.dir)),
  );
  return (path) => {
    const f = clean(path);
    return hashed.has(f) || (generated.has(f) && !listed.has(f));
  };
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
