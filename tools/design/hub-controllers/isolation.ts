/**
 * The skeleton, its fixtures and the stand-in are test-only: no shipped file
 * under `packages/` or `plugin/` (a file outside `__tests__` and not a test
 * file) may import them, directly or through any resolved dependency, so a
 * fixture handler can never become part of a program that ships.
 *
 * A specifier is resolved the way the runtime resolves it: relative and
 * absolute paths, file URLs, workspace package names through their exports,
 * configured path aliases and subpath imports from the importing file's
 * nearest package manifest. Overlapping `*` patterns pick the most specific
 * match, and a conditional mapping picks the first matching condition for
 * the load mode (`import` or `require`) in mapping order, inspecting each
 * runtime's condition set. A local dependency form the
 * gate cannot inspect, a computed runtime import, and a dependency it cannot
 * read or parse, is reported rather than skipped: an import graph with a
 * hole cannot show the boundary. A local dependency in an excluded
 * directory is still read and followed when the repository tracks it or the
 * build wrote it; one on generated or build output that is not there is
 * reported rather than taken as external. A `require` or `mock.module` call
 * is a module load unless an enclosing scope binds `require`, or binds `mock`
 * to a value known not to be Bun's test `mock` imported from `bun:test`
 * (imported under any alias, through a `bun:test` namespace member, or
 * copied through a binding); a parameter or any binding whose value cannot
 * be told may hold the loader, and a computed member of a known mock whose
 * key is not a constant string fails closed. A parameter initializer sees
 * the parameters, not the function body's hoisted `var`s, and a `switch`
 * discriminant is evaluated outside its cases' scope. Every file whose
 * transpiled source names `require` or `mock`, or calls `import(`, is parsed
 * and visited, so every member spelling (`mock.module`, `mock["module"]`,
 * `mock["\x6dodule"]`, ``mock[`module`]``) is read as a module load; a file
 * naming none of them can carry only static imports and re-exports.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile, repoFiles } from "../../../lib/files.ts";
import { isRecord } from "../../../lib/record.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import {
  type LoadMode,
  type RuntimeLoad,
  runtimeImportsOf,
} from "./isolation-scope.ts";

const SCANNED = ["packages", "plugin"];
/** Directories that hold installed or version-control data, never repository source. */
const EXTERNAL = new Set(["node_modules", ".git"]);
/** Directories the repository treats as fixtures, generated or build output, not starting source. */
const SKIPPED = new Set([
  ...EXTERNAL,
  "generated",
  "dist",
  "fixtures",
  "fixture",
]);
const CODE = /\.(?:[cm]?[jt]sx?)$/u;
/** The test-only modules and the import forms that name them. */
const TEST_ONLY =
  /^tools\/design\/(?:hub-controllers\/|hub-contract\/|verify-hub-controllers|verify-hub-contract-cases)/u;
const EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
];
const BUILTINS = new Set(builtinModules);

/** The test-only path a specifier names, when it names one. */
function testOnlyTarget(path: string): string | undefined {
  return TEST_ONLY.test(path) ? path : undefined;
}

/** Whether a path is test code, which does not ship. */
const isTestPath = (path: string): boolean =>
  path.split("/").includes("__tests__") ||
  /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path);

/** Whether a path is a shipped source file under one of the scanned directories. */
const isScanned = (path: string): boolean =>
  CODE.test(path) &&
  !isTestPath(path) &&
  !path.split("/").some((part) => SKIPPED.has(part)) &&
  SCANNED.some((top) => path.startsWith(`${top}/`));

interface Edge {
  readonly to: string;
  readonly target?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Workspace {
  readonly name: string;
  readonly dir: string;
  readonly manifest: Record<string, unknown>;
}

interface ResolutionContext {
  readonly root: string;
  readonly files: ReadonlySet<string>;
  readonly workspaces: readonly Workspace[];
  readonly npm: ReadonlySet<string>;
  readonly paths: Readonly<Record<string, readonly string[]>>;
  readonly baseUrl: string;
  readonly imports: Readonly<Record<string, unknown>>;
}

type Resolution =
  | { readonly kind: "external" }
  | { readonly kind: "local"; readonly to: string }
  | { readonly kind: "test-only"; readonly to: string }
  | { readonly kind: "uninspectable"; readonly specifier: string };

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    swallow(error, `${path} is not readable JSON`);
    return undefined;
  }
}

function lockPackageNames(root: string): Set<string> {
  try {
    const doc: unknown = Bun.JSONC.parse(
      readFileSync(join(root, "bun.lock"), "utf8"),
    );
    const packages =
      isRecord(doc) && isRecord(doc.packages) ? doc.packages : {};
    return new Set(Object.keys(packages).map(packageName));
  } catch (error) {
    swallow(error, "bun.lock is not a readable lockfile");
    return new Set();
  }
}

/** The package a bare specifier names: `@scope/name` or `name`, without a subpath. */
function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@")
    ? parts.slice(0, 2).join("/")
    : (parts[0] ?? specifier);
}

function workspacesOf(root: string, files: ReadonlySet<string>): Workspace[] {
  const found: Workspace[] = [];
  for (const file of files) {
    if (!/^packages\/[^/]+\/package\.json$/u.test(file)) continue;
    const doc = readJson(join(root, file));
    if (!isRecord(doc) || typeof doc.name !== "string") continue;
    found.push({ name: doc.name, dir: posix.dirname(file), manifest: doc });
  }
  return found;
}

function contextOf(
  root: string,
  files: ReadonlySet<string>,
): ResolutionContext {
  const tsconfig = readJson(join(root, "tsconfig.json"));
  const options =
    isRecord(tsconfig) && isRecord(tsconfig.compilerOptions)
      ? tsconfig.compilerOptions
      : {};
  const rawPaths = options.paths;
  const paths: Record<string, readonly string[]> = {};
  if (isRecord(rawPaths))
    for (const [pattern, targets] of Object.entries(rawPaths))
      if (
        Array.isArray(targets) &&
        targets.every((target) => typeof target === "string")
      )
        paths[pattern] = targets;
  const manifest = readJson(join(root, "package.json"));
  return {
    root,
    files,
    workspaces: workspacesOf(root, files),
    npm: lockPackageNames(root),
    paths,
    baseUrl: typeof options.baseUrl === "string" ? options.baseUrl : ".",
    imports:
      isRecord(manifest) && isRecord(manifest.imports) ? manifest.imports : {},
  };
}

/** The known repository file `base` names, trying each implied extension. */
function resolveKnown(
  base: string,
  files: ReadonlySet<string>,
): string | undefined {
  const normalized = posix.normalize(base);
  if (normalized === ".." || normalized.startsWith("../")) return undefined;
  for (const extension of EXTENSIONS) {
    const candidate = `${normalized}${extension}`;
    if (files.has(candidate)) return candidate;
  }
  for (const extension of EXTENSIONS.slice(1)) {
    const candidate = `${normalized}/index${extension}`;
    if (files.has(candidate)) return candidate;
  }
  return undefined;
}

function isSkipped(path: string): boolean {
  return path.split("/").some((part) => SKIPPED.has(part));
}

function isExternal(path: string): boolean {
  return path.split("/").some((part) => EXTERNAL.has(part));
}

/** Whether `path` is a regular file on disk. */
function isFileOnDisk(root: string, path: string): boolean {
  const target = statSync(join(root, path), { throwIfNoEntry: false });
  return target?.isFile() ?? false;
}

/** The on-disk file an import into an excluded directory names, trying each implied extension. */
function resolveOnDisk(base: string, root: string): string | undefined {
  const normalized = posix.normalize(base);
  if (normalized === ".." || normalized.startsWith("../")) return undefined;
  for (const extension of EXTENSIONS) {
    const candidate = `${normalized}${extension}`;
    if (isFileOnDisk(root, candidate)) return candidate;
  }
  for (const extension of EXTENSIONS.slice(1)) {
    const candidate = `${normalized}/index${extension}`;
    if (isFileOnDisk(root, candidate)) return candidate;
  }
  return undefined;
}

function localResolution(path: string): Resolution {
  const target = testOnlyTarget(path);
  if (target !== undefined) return { kind: "test-only", to: target };
  if (isExternal(path)) return { kind: "external" };
  return { kind: "local", to: path };
}

/** The resolution of a lexical path under the repository root. */
function targetResolution(
  base: string,
  specifier: string,
  context: ResolutionContext,
): Resolution {
  if (
    base === "" ||
    base === ".." ||
    base.startsWith("../") ||
    posix.isAbsolute(base)
  )
    return { kind: "uninspectable", specifier };
  const skipped = isSkipped(base);
  const actual =
    resolveKnown(base, context.files) ??
    (skipped && !isExternal(base)
      ? resolveOnDisk(base, context.root)
      : undefined);
  if (actual !== undefined) return localResolution(actual);
  const lexical = testOnlyTarget(base);
  if (lexical !== undefined) return { kind: "test-only", to: lexical };
  if (isExternal(base)) return { kind: "external" };
  return { kind: "uninspectable", specifier };
}

function relativeResolution(
  from: string,
  specifier: string,
  context: ResolutionContext,
): Resolution {
  const clean = specifier.split(/[?#]/u)[0] ?? specifier;
  const base = posix.normalize(posix.join(posix.dirname(from), clean));
  return targetResolution(base, specifier, context);
}

/** The repository-relative path an absolute path names, when it is inside the root. */
function localPathResolution(
  path: string,
  specifier: string,
  context: ResolutionContext,
): Resolution {
  const rel = relative(resolve(context.root), resolve(path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
    return { kind: "uninspectable", specifier };
  return targetResolution(rel.replaceAll("\\", "/"), specifier, context);
}

function patternMatch(pattern: string, specifier: string): string | undefined {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === specifier ? "" : undefined;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return specifier.startsWith(prefix) &&
    specifier.endsWith(suffix) &&
    specifier.length >= prefix.length + suffix.length
    ? specifier.slice(prefix.length, specifier.length - suffix.length)
    : undefined;
}

/** The runtime's pattern order: the longer base before `*` wins, then the longer key. */
function patternCompare(a: string, b: string): number {
  const aStar = a.indexOf("*");
  const bStar = b.indexOf("*");
  const aBase = aStar === -1 ? a.length : aStar + 1;
  const bBase = bStar === -1 ? b.length : bStar + 1;
  if (aBase !== bBase) return bBase - aBase;
  if (aStar === -1) return 1;
  if (bStar === -1) return -1;
  return b.length - a.length;
}

interface PatternMatch<T> {
  readonly key: string;
  readonly value: T;
  readonly matched: string;
}

/** The exact or most specific wildcard key in `records` matching `specifier`. */
function bestPattern<T>(
  records: Readonly<Record<string, T>>,
  specifier: string,
): PatternMatch<T> | undefined {
  if (Object.hasOwn(records, specifier))
    return { key: specifier, value: records[specifier] as T, matched: "" };
  let best: PatternMatch<T> | undefined;
  for (const [key, value] of Object.entries(records)) {
    if (key.indexOf("*") !== key.lastIndexOf("*")) continue;
    const matched = patternMatch(key, specifier);
    if (matched === undefined) continue;
    if (best === undefined || patternCompare(key, best.key) < 0)
      best = { key, value, matched };
  }
  return best;
}

function aliasResolution(
  specifier: string,
  context: ResolutionContext,
): Resolution[] | undefined {
  const found = bestPattern(context.paths, specifier);
  if (found === undefined) return undefined;
  for (const target of found.value) {
    const base = posix.normalize(
      posix.join(context.baseUrl, target.replaceAll("*", found.matched)),
    );
    const resolution = targetResolution(base, specifier, context);
    if (resolution.kind !== "uninspectable") return [resolution];
  }
  return [{ kind: "uninspectable", specifier }];
}

/** The condition sets the runtimes this repository may load under use for a mode. */
const CONDITION_SETS: Readonly<
  Record<LoadMode, readonly ReadonlySet<string>[]>
> = {
  import: [new Set(["node", "import"]), new Set(["bun", "node", "import"])],
  require: [new Set(["node", "require"]), new Set(["bun", "node", "require"])],
};

/** The target a conditional mapping selects for one set of active conditions, in key order. */
function conditionTarget(
  value: unknown,
  conditions: ReadonlySet<string>,
): string | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (key !== "default" && !conditions.has(key)) continue;
    const found = conditionTarget(entry, conditions);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The targets a conditional mapping selects, one per runtime condition set that applies. */
function conditionTargets(value: unknown, mode: LoadMode): string[] {
  const found = new Set<string>();
  for (const conditions of CONDITION_SETS[mode]) {
    const target = conditionTarget(value, conditions);
    if (target !== undefined) found.add(target);
  }
  return [...found];
}

function exportTargets(
  exportsField: unknown,
  subpath: string,
  mode: LoadMode,
): string[] {
  if (typeof exportsField === "string")
    return subpath === "." ? [exportsField] : [];
  if (!isRecord(exportsField)) return [];
  const keyed = Object.keys(exportsField).some((key) => key.startsWith("."));
  if (!keyed)
    return subpath === "." ? conditionTargets(exportsField, mode) : [];
  const found = bestPattern(exportsField, subpath);
  if (found === undefined) return [];
  const targets = conditionTargets(found.value, mode);
  return found.key.includes("*")
    ? targets.map((target) => target.replaceAll("*", found.matched))
    : targets;
}

function workspaceResolution(
  workspace: Workspace,
  specifier: string,
  context: ResolutionContext,
  mode: LoadMode,
): Resolution[] {
  const sub =
    specifier === workspace.name
      ? ""
      : specifier.slice(workspace.name.length + 1);
  const subpath = sub === "" ? "." : `./${sub}`;
  const exportsField = workspace.manifest.exports;
  const targets =
    exportsField === undefined
      ? [
          sub === ""
            ? typeof workspace.manifest.main === "string"
              ? workspace.manifest.main
              : "./index.ts"
            : `./${sub}`,
        ]
      : exportTargets(exportsField, subpath, mode);
  if (targets.length === 0) return [{ kind: "uninspectable", specifier }];
  return targets.map((target) =>
    targetResolution(
      posix.normalize(posix.join(workspace.dir, target)),
      specifier,
      context,
    ),
  );
}

/** The package scope `from` sits in: the nearest manifest above it and its `imports`. */
function packageScopeOf(
  from: string,
  context: ResolutionContext,
): { dir: string; imports: Readonly<Record<string, unknown>> } {
  for (let dir = posix.dirname(from); ; dir = posix.dirname(dir)) {
    const manifest = dir === "." ? "package.json" : `${dir}/package.json`;
    if (context.files.has(manifest)) {
      const doc = readJson(join(context.root, manifest));
      const imports = isRecord(doc) && isRecord(doc.imports) ? doc.imports : {};
      return { dir: dir === "." ? "" : dir, imports };
    }
    if (dir === ".") break;
  }
  return { dir: "", imports: context.imports };
}

/** The targets an `imports` map resolves for `specifier` in a load mode. */
function importsTargets(
  imports: Readonly<Record<string, unknown>>,
  specifier: string,
  mode: LoadMode,
): string[] {
  const found = bestPattern(imports, specifier);
  if (found === undefined) return [];
  const targets = conditionTargets(found.value, mode);
  return found.key.includes("*")
    ? targets.map((target) => target.replaceAll("*", found.matched))
    : targets;
}

function subpathImportResolution(
  from: string,
  specifier: string,
  context: ResolutionContext,
  mode: LoadMode,
): Resolution[] {
  const scope = packageScopeOf(from, context);
  const targets = importsTargets(scope.imports, specifier, mode);
  if (targets.length === 0) return [{ kind: "uninspectable", specifier }];
  const manifest =
    scope.dir === "" ? "package.json" : `${scope.dir}/package.json`;
  return targets.flatMap((target) => {
    if (target.startsWith("./") || target.startsWith("../")) {
      const base = posix.normalize(posix.join(scope.dir, target));
      return [targetResolution(base, specifier, context)];
    }
    return resolveSpecifier(manifest, target, context, mode);
  });
}

function isBuiltin(specifier: string): boolean {
  return (
    specifier.startsWith("node:") ||
    specifier === "bun" ||
    specifier.startsWith("bun:") ||
    BUILTINS.has(packageName(specifier))
  );
}

function resolveSpecifier(
  from: string,
  specifier: string,
  context: ResolutionContext,
  mode: LoadMode,
): Resolution[] {
  if (/^\.{1,2}\//u.test(specifier))
    return [relativeResolution(from, specifier, context)];
  if (specifier.startsWith("file:")) {
    try {
      return [
        localPathResolution(fileURLToPath(specifier), specifier, context),
      ];
    } catch (error) {
      swallow(error, `${specifier} is not a usable file URL`);
      return [{ kind: "uninspectable", specifier }];
    }
  }
  if (specifier.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(specifier))
    return [localPathResolution(specifier, specifier, context)];
  if (isBuiltin(specifier)) return [{ kind: "external" }];
  if (specifier.startsWith("#"))
    return subpathImportResolution(from, specifier, context, mode);
  const alias = aliasResolution(specifier, context);
  if (alias !== undefined) return alias;
  const workspace = context.workspaces
    .filter((w) => specifier === w.name || specifier.startsWith(`${w.name}/`))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (workspace !== undefined)
    return workspaceResolution(workspace, specifier, context, mode);
  if (context.npm.has(packageName(specifier))) return [{ kind: "external" }];
  return [{ kind: "uninspectable", specifier }];
}

interface Node {
  readonly edges: readonly Edge[];
  readonly testOnly?: string;
  readonly problem?: string;
}

/** The imports of one source file, keeping what the gate could not inspect instead of dropping it. */
function nodeOf(context: ResolutionContext, from: string): Node {
  let loads: RuntimeLoad[];
  try {
    loads = runtimeImportsOf(from, readRegularFile(join(context.root, from)));
  } catch (error) {
    return {
      edges: [],
      problem: `could not be read or parsed: ${messageOf(error)}`,
    };
  }
  const edges: Edge[] = [];
  let testOnly: string | undefined;
  let problem: string | undefined;
  for (const load of loads) {
    if (load.problem !== undefined) {
      problem ??= load.problem;
      continue;
    }
    if (load.specifier === null) {
      problem ??=
        "imports a computed module specifier, which the gate cannot inspect";
      continue;
    }
    const found = resolveSpecifier(from, load.specifier, context, load.mode);
    for (const resolution of found) {
      if (resolution.kind === "test-only") {
        testOnly ??= resolution.to;
        edges.push({ to: resolution.to, target: resolution.to });
      } else if (resolution.kind === "local") {
        edges.push({ to: resolution.to });
      } else if (resolution.kind === "uninspectable") {
        problem ??= `imports ${load.specifier}, which the gate cannot inspect`;
      }
    }
  }
  return {
    edges,
    ...(testOnly === undefined ? {} : { testOnly }),
    ...(problem === undefined ? {} : { problem }),
  };
}

type Reach =
  | { readonly kind: "target" }
  | {
      readonly kind: "problem";
      readonly path: string;
      readonly problem: string;
    };

/** What a chain of resolved imports from `start` reaches first. */
function reachFrom(
  start: string,
  nodeAt: (file: string) => Node | undefined,
): Reach | undefined {
  const pending = [start];
  const seen = new Set<string>([start]);
  while (pending.length > 0) {
    const file = pending.shift() as string;
    const node = nodeAt(file);
    if (node === undefined) continue;
    if (node.testOnly !== undefined) return { kind: "target" };
    if (node.problem !== undefined)
      return { kind: "problem", path: file, problem: node.problem };
    for (const edge of node.edges) {
      if (edge.target !== undefined) return { kind: "target" };
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      pending.push(edge.to);
    }
  }
  return undefined;
}

/**
 * Each file under `packages/` or `plugin/` whose resolved imports reach a
 * test-only module directly or through any resolved dependency chain, whose
 * imports the gate cannot inspect, or through a dependency it cannot read or
 * parse. A directory that is not there is an issue too.
 */
export function isolationIssues(root: string): {
  files: number;
  issues: string[];
} {
  const issues: string[] = [];
  for (const top of SCANNED)
    if (!existsSync(join(root, top)))
      issues.push(`${top}/: not found, so its imports were not checked`);
  const all = repoFiles(root).map((file) => file.replaceAll("\\", "/"));
  const files = new Set(all);
  const sources = all.filter((path) => CODE.test(path) && !isSkipped(path));
  const context = contextOf(root, files);
  const shipped = sources.filter(isScanned);
  const nodes = new Map<string, Node>();
  for (const source of sources) nodes.set(source, nodeOf(context, source));
  // A reached dependency in an excluded directory is still read and followed.
  const nodeAt = (file: string): Node | undefined => {
    if (!CODE.test(file)) return undefined;
    if (!files.has(file) && !(isSkipped(file) && isFileOnDisk(root, file)))
      return undefined;
    let node = nodes.get(file);
    if (node === undefined) {
      node = nodeOf(context, file);
      nodes.set(file, node);
    }
    return node;
  };
  for (const start of shipped) {
    const reached = reachFrom(start, nodeAt);
    if (reached === undefined) continue;
    if (reached.kind === "target")
      issues.push(`${start}: imports a test-only Hub controller module`);
    else if (reached.path === start)
      issues.push(`${start}: ${reached.problem}`);
    else
      issues.push(
        `${start}: reaches ${reached.path}, which ${reached.problem}`,
      );
  }
  return { files: shipped.length, issues };
}
