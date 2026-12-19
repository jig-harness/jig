/**
 * The skeleton, its fixtures and the stand-in are test-only: nothing under
 * `packages/` or `plugin/` may import them, directly or through any resolved
 * dependency, so a fixture handler can never become part of a program that
 * ships.
 *
 * A specifier is resolved the way the runtime resolves it: relative and
 * absolute paths, file URLs, workspace package names through their exports,
 * configured path aliases and subpath imports. A local dependency form the
 * gate cannot inspect, and a dependency it cannot read or parse, is reported
 * rather than skipped: an import graph with a hole cannot show the boundary.
 */
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile, repoFiles } from "../../../lib/files.ts";
import { isRecord } from "../../../lib/record.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import { scanSpecifiers } from "../../../scripts/test-reach.ts";

const SCANNED = ["packages", "plugin"];
/** Directories the repository treats as fixtures, generated or installed code, not maintained source. */
const SKIPPED = new Set([
  "node_modules",
  ".git",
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

/** Whether a path is a source file under one of the scanned directories. */
const isScanned = (path: string): boolean =>
  CODE.test(path) &&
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

function localResolution(path: string): Resolution {
  const target = testOnlyTarget(path);
  if (target !== undefined) return { kind: "test-only", to: target };
  if (isSkipped(path)) return { kind: "external" };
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
  if (isSkipped(base)) return { kind: "external" };
  const actual = resolveKnown(base, context.files);
  if (actual !== undefined) return localResolution(actual);
  const lexical = testOnlyTarget(base);
  return lexical === undefined
    ? { kind: "uninspectable", specifier }
    : { kind: "test-only", to: lexical };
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

function aliasResolution(
  specifier: string,
  context: ResolutionContext,
): Resolution | undefined {
  for (const [pattern, targets] of Object.entries(context.paths)) {
    const matched = patternMatch(pattern, specifier);
    if (matched === undefined) continue;
    for (const target of targets) {
      const base = posix.normalize(
        posix.join(context.baseUrl, target.replaceAll("*", matched)),
      );
      const found = targetResolution(base, specifier, context);
      if (found.kind !== "uninspectable") return found;
    }
    return { kind: "uninspectable", specifier };
  }
  return undefined;
}

/** The target of an exports or imports entry, following its conditions. */
function conditionTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  for (const condition of ["bun", "import", "default", "node", "require"]) {
    const found = conditionTarget(value[condition]);
    if (found !== undefined) return found;
  }
  for (const entry of Object.values(value)) {
    const found = conditionTarget(entry);
    if (found !== undefined) return found;
  }
  return undefined;
}

function exportTarget(
  exportsField: unknown,
  subpath: string,
): string | undefined {
  if (typeof exportsField === "string")
    return subpath === "." ? exportsField : undefined;
  if (!isRecord(exportsField)) return undefined;
  const keyed = Object.keys(exportsField).some((key) => key.startsWith("."));
  if (!keyed)
    return subpath === "." ? conditionTarget(exportsField) : undefined;
  if (subpath in exportsField) return conditionTarget(exportsField[subpath]);
  for (const [key, value] of Object.entries(exportsField)) {
    const matched = patternMatch(key, subpath);
    if (matched === undefined) continue;
    const target = conditionTarget(value);
    if (target !== undefined) return target.replaceAll("*", matched);
  }
  return undefined;
}

function workspaceResolution(
  workspace: Workspace,
  specifier: string,
  context: ResolutionContext,
): Resolution {
  const sub =
    specifier === workspace.name
      ? ""
      : specifier.slice(workspace.name.length + 1);
  const subpath = sub === "" ? "." : `./${sub}`;
  const exportsField = workspace.manifest.exports;
  const target =
    exportsField === undefined
      ? sub === ""
        ? typeof workspace.manifest.main === "string"
          ? workspace.manifest.main
          : "./index.ts"
        : `./${sub}`
      : exportTarget(exportsField, subpath);
  if (target === undefined) return { kind: "uninspectable", specifier };
  const base = posix.normalize(posix.join(workspace.dir, target));
  return targetResolution(base, specifier, context);
}

function subpathImportResolution(
  specifier: string,
  context: ResolutionContext,
): Resolution {
  const target = exportTarget(context.imports, specifier);
  if (target === undefined) return { kind: "uninspectable", specifier };
  return targetResolution(posix.normalize(target), specifier, context);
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
): Resolution {
  if (/^\.{1,2}\//u.test(specifier))
    return relativeResolution(from, specifier, context);
  if (specifier.startsWith("file:")) {
    try {
      return localPathResolution(fileURLToPath(specifier), specifier, context);
    } catch (error) {
      swallow(error, `${specifier} is not a usable file URL`);
      return { kind: "uninspectable", specifier };
    }
  }
  if (specifier.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(specifier))
    return localPathResolution(specifier, specifier, context);
  if (isBuiltin(specifier)) return { kind: "external" };
  if (specifier.startsWith("#"))
    return subpathImportResolution(specifier, context);
  const alias = aliasResolution(specifier, context);
  if (alias !== undefined) return alias;
  const workspace = context.workspaces
    .filter((w) => specifier === w.name || specifier.startsWith(`${w.name}/`))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (workspace !== undefined)
    return workspaceResolution(workspace, specifier, context);
  if (context.npm.has(packageName(specifier))) return { kind: "external" };
  return { kind: "uninspectable", specifier };
}

interface Node {
  readonly edges: readonly Edge[];
  readonly testOnly?: string;
  readonly problem?: string;
}

/** The imports of one source file, keeping what the gate could not inspect instead of dropping it. */
function nodeOf(context: ResolutionContext, from: string): Node {
  let specifiers: string[];
  try {
    specifiers = scanSpecifiers(
      from,
      readRegularFile(join(context.root, from)),
    );
  } catch (error) {
    return {
      edges: [],
      problem: `could not be read or parsed: ${messageOf(error)}`,
    };
  }
  const edges: Edge[] = [];
  let testOnly: string | undefined;
  let problem: string | undefined;
  for (const specifier of specifiers) {
    const found = resolveSpecifier(from, specifier, context);
    if (found.kind === "test-only") {
      testOnly ??= found.to;
      edges.push({ to: found.to, target: found.to });
    } else if (found.kind === "local") {
      edges.push({ to: found.to });
    } else if (found.kind === "uninspectable") {
      problem ??= `imports ${specifier}, which the gate cannot inspect`;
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
  nodes: ReadonlyMap<string, Node>,
): Reach | undefined {
  const pending = [start];
  const seen = new Set<string>([start]);
  while (pending.length > 0) {
    const file = pending.shift() as string;
    const node = nodes.get(file);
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
  for (const start of shipped) {
    const reached = reachFrom(start, nodes);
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
