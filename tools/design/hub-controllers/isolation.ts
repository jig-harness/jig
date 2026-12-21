/**
 * The skeleton, its fixtures and the stand-in are test-only: no shipped file
 * under `packages/` or `plugin/` (one outside `__tests__` and not a test file)
 * may import them, directly or through any file it loads, so a fixture
 * handler can never become part of a program that ships.
 *
 * The check knows the loading forms shipped code uses and refuses the rest,
 * so a new form is a finding until someone teaches it here:
 *
 * - `import … from`, `export … from` and `import(…)` with a literal path,
 *   type-only ones included, are followed;
 * - a path is relative, a built-in, an installed package, or a workspace
 *   package's entry that its `exports` maps to one plain file. Subpath
 *   imports (`#name`), path aliases, conditional or wildcard exports, URLs and
 *   absolute paths are refused, and so is a page, which can load scripts,
 *   unless `type: "text"` makes it a string;
 * - a computed path, `require` and `createRequire` under any receiver,
 *   `import x = require(…)`, `new Worker(…)` and the modules in
 *   `REFUSED_MODULES` are refused. `bun:test` is one of them, so shipped code
 *   never holds the `mock` whose `module` method loads a file. A module's own
 *   top-level `function require` is not the loader;
 * - a string that names a test-only module is refused wherever it stands,
 *   whatever call it is passed to;
 * - a file that is missing, is a link or does not parse is refused.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, posix } from "node:path";
import { parseSync } from "oxc-parser";
import { repoFiles } from "../../../lib/files.ts";
import { isRecord } from "../../../lib/record.ts";
import { type AstNode, isNode } from "../../../scripts/check-throws.ts";
import {
  literalText,
  resolveImport,
  UnreadableSource,
} from "../../../scripts/import-graph.ts";

const SCANNED = ["packages", "plugin"];
const CODE = /\.[cm]?[jt]sx?$/u;
/** The test-only modules, by repository path. */
const TEST_ONLY =
  /^tools\/design\/(?:hub-controllers\/|hub-contract\/|verify-hub-controllers|verify-hub-contract-cases)/u;
/** Text that names one of them, from any directory. */
const NAMES_TEST_ONLY =
  /\bhub-controllers\b|\bhub-contract\/|\bverify-hub-(?:controllers|contract-cases)\b/u;
const BUILTINS = new Set(builtinModules);
/** Built-ins that load a file by a path the check does not see. */
const REFUSED_MODULES = new Set(["bun:test", "module", "vm", "worker_threads"]);
const LOADER_NAMES = new Set(["require", "createRequire"]);
const SOURCED = new Set([
  "ImportDeclaration",
  "ExportAllDeclaration",
  "ExportNamedDeclaration",
  "ImportExpression",
  "TSImportType",
]);

const TARGET = "imports a test-only Hub controller module";
const NAMED = "names a test-only Hub controller module";
const cannotInspect = (what: string): string =>
  `${what}, which the gate cannot inspect`;
const unreadable = (error: unknown): string =>
  `could not be read or parsed: ${error instanceof Error ? error.message : String(error)}`;

/** Whether a path is a shipped file under one of the scanned directories. */
const isShipped = (path: string): boolean =>
  SCANNED.some((top) => path.startsWith(`${top}/`)) &&
  !path.split("/").includes("__tests__") &&
  !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path);

interface Tree {
  readonly root: string;
  readonly realRoot: string;
  readonly files: ReadonlySet<string>;
  /** Each workspace package's directory and `exports`, by package name. */
  readonly workspaces: ReadonlyMap<string, readonly [string, unknown]>;
  readonly installed: ReadonlySet<string>;
}

const isFile = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** A file's text; one reached through a link is refused, because its imports resolve elsewhere. */
function readSource(realRoot: string, path: string): string {
  const full = join(realRoot, path);
  if (!isFile(full) || realpathSync(full) !== full)
    throw new UnreadableSource("a link, or not a regular file");
  return readFileSync(full, "utf8");
}

const readRecord = (
  realRoot: string,
  path: string,
): Record<string, unknown> => {
  const doc: unknown = Bun.JSONC.parse(readSource(realRoot, path));
  if (!isRecord(doc))
    throw new UnreadableSource(`${path} does not hold an object`);
  return doc;
};

/** The package a bare specifier names, without its subpath. */
const packageName = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

function treeOf(root: string): Tree {
  const realRoot = realpathSync(root);
  const files = new Set(repoFiles(root));
  const workspaces = new Map<string, readonly [string, unknown]>();
  for (const file of files) {
    if (!/^packages\/[^/]+\/package\.json$/u.test(file)) continue;
    const { name, exports } = readRecord(realRoot, file);
    if (typeof name === "string") workspaces.set(name, [file, exports]);
  }
  const { packages } = files.has("bun.lock")
    ? readRecord(realRoot, "bun.lock")
    : {};
  const installed = isRecord(packages) ? Object.keys(packages) : [];
  return {
    root,
    realRoot,
    files,
    workspaces,
    installed: new Set(installed.map(packageName)),
  };
}

/** The repository file a relative path reaches, tracked or written by the build; a page can load scripts, so none unless it is read as text. */
function localFile(
  tree: Tree,
  from: string,
  path: string,
  asText = false,
): string | undefined {
  const base = posix.normalize(posix.join(posix.dirname(from), path));
  if (TEST_ONLY.test(base)) return base;
  if (base.startsWith("../") || (base.endsWith(".html") && !asText))
    return undefined;
  return (
    resolveImport(from, path, tree.files) ??
    (isFile(join(tree.root, base)) ? base : undefined)
  );
}

/** The repository file an installed or workspace package specifier loads, as `resolveSpecifier` returns it. */
function packageFile(tree: Tree, specifier: string): string | null | undefined {
  const name = packageName(specifier);
  const workspace = tree.workspaces.get(name);
  if (workspace === undefined)
    return tree.installed.has(name) ? null : undefined;
  const [manifest, exports] = workspace;
  const entry = `.${specifier.slice(name.length)}`;
  if (!isRecord(exports) || !Object.hasOwn(exports, entry)) return undefined;
  const target = exports[entry];
  return typeof target === "string"
    ? localFile(tree, manifest, target)
    : undefined;
}

/** The repository file `specifier` loads, `null` for code from elsewhere, `undefined` when it cannot be told. */
function resolveSpecifier(
  tree: Tree,
  from: string,
  specifier: string,
  asText: boolean,
): string | null | undefined {
  if (/^\.{1,2}\//u.test(specifier))
    return localFile(tree, from, specifier, asText);
  const builtin = specifier.replace(/^node:/u, "");
  if (REFUSED_MODULES.has(builtin)) return undefined;
  return BUILTINS.has(builtin) || /^bun(?::|$)/u.test(specifier)
    ? null
    : packageFile(tree, specifier);
}

/** Whether the module declares its own top-level `function require`. */
const declaresRequire = (program: AstNode): boolean =>
  (program.body as AstNode[]).some(
    (statement) =>
      statement.type === "FunctionDeclaration" &&
      isNode(statement.id) &&
      statement.id.name === "require",
  );

/** Whether `node` is that function's name, at its declaration or a call. */
const isOwnRequire = (node: AstNode, parent: AstNode | undefined): boolean =>
  node.name === "require" &&
  ((parent?.type === "FunctionDeclaration" && parent.id === node) ||
    (parent?.type === "CallExpression" && parent.callee === node));

/** Whether `node` names a loader: an identifier, or a member read by a literal name. */
function namesLoader(node: AstNode, parent: AstNode | undefined): boolean {
  if (node.type === "Identifier") return LOADER_NAMES.has(String(node.name));
  return (
    parent?.type === "MemberExpression" &&
    parent.property === node &&
    LOADER_NAMES.has(literalText(node) ?? "")
  );
}

/** The loading form `node` is that the check does not follow, if it is one. */
function refusedForm(
  node: AstNode,
  parent: AstNode | undefined,
  ownRequire: boolean,
): string | undefined {
  if (node.type === "TSExternalModuleReference")
    return cannotInspect("loads a module with require");
  if (node.type === "NewExpression" && isNode(node.callee))
    return node.callee.name === "Worker"
      ? cannotInspect("starts a worker")
      : undefined;
  if (!namesLoader(node, parent) || (ownRequire && isOwnRequire(node, parent)))
    return undefined;
  return cannotInspect("uses require or createRequire");
}

const NEEDS_FULL_WALK = /require|Require|Worker|\\|import\s*\(|\bdeclare\b/u;

const textOf = (node: AstNode): string =>
  node.type === "TemplateElement"
    ? String((node.value as { cooked?: unknown }).cooked)
    : (literalText(node) ?? "");

interface Source {
  readonly loads: readonly string[];
  readonly problem?: string;
}

/** Whether an import declaration asks for its file as a string. */
const readsAsText = ({ attributes }: AstNode): boolean =>
  Array.isArray(attributes) &&
  attributes.some(
    (attribute: unknown) =>
      isNode(attribute) &&
      isNode(attribute.key) &&
      (attribute.key.name ?? attribute.key.value) === "type" &&
      isNode(attribute.value) &&
      literalText(attribute.value) === "text",
  );

const SKIP_KEYS = new Set(["parent", "type", "start", "end"]);

function visitChildNodes(
  node: AstNode,
  visit: (child: AstNode, parent: AstNode) => void,
): void {
  for (const key in node) {
    if (SKIP_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) visit(item, node);
    } else if (isNode(value)) visit(value, node);
  }
}

/** What one parsed file loads, and the first thing in it the check refuses. */
function sourceOf(
  tree: Tree,
  from: string,
  program: AstNode,
  text: string,
): Source {
  const loads: string[] = [];
  let problem: string | undefined;
  const load = (node: AstNode): void => {
    if (!isNode(node.source)) return;
    const specifier = literalText(node.source);
    const to =
      specifier === null
        ? undefined
        : resolveSpecifier(tree, from, specifier, readsAsText(node));
    if (typeof to === "string") loads.push(to);
    if (to === undefined)
      problem ??= cannotInspect(
        `imports ${specifier ?? "a computed module specifier"}`,
      );
  };
  // When no text can trigger a dynamic/nested load, worker, loader name,
  // unicode-escaped identifier, or test-only mention, every import/export
  // declaration sits directly in `program.body`.
  if (!NEEDS_FULL_WALK.test(text) && !NAMES_TEST_ONLY.test(text)) {
    for (const statement of program.body as AstNode[])
      if (SOURCED.has(statement.type)) load(statement);
    return { loads, ...(problem === undefined ? {} : { problem }) };
  }
  const ownRequire = declaresRequire(program);
  const visit = (node: AstNode, parent?: AstNode): void => {
    if (SOURCED.has(node.type)) load(node);
    else {
      problem ??= refusedForm(node, parent, ownRequire);
      if (NAMES_TEST_ONLY.test(textOf(node))) problem ??= NAMED;
    }
    visitChildNodes(node, visit);
  };
  visit(program);
  return { loads, ...(problem === undefined ? {} : { problem }) };
}

function readNode(tree: Tree, path: string): Source {
  try {
    const text = readSource(tree.realRoot, path);
    const parsed = parseSync(path, text, { sourceType: "unambiguous" });
    if (parsed.errors.length > 0)
      throw new UnreadableSource("it does not parse");
    return sourceOf(tree, path, parsed.program as unknown as AstNode, text);
  } catch (error) {
    return { loads: [], problem: unreadable(error) };
  }
}

/** The first issue the files `start` loads hold, nearest first. */
function issueFrom(
  start: string,
  sourceAt: (path: string) => Source,
): string | undefined {
  const reached = new Set([start]);
  for (const path of reached) {
    if (!CODE.test(path)) continue;
    const { loads, problem } = sourceAt(path);
    if (loads.some((to) => TEST_ONLY.test(to))) return TARGET;
    if (problem !== undefined)
      return path === start ? problem : `reaches ${path}, which ${problem}`;
    for (const to of loads) reached.add(to);
  }
  return undefined;
}

/** Why a compiler configuration would resolve a path the check does not follow. */
function aliasIssue(root: string, path: string): string | undefined {
  const { compilerOptions } = readRecord(root, path);
  return isRecord(compilerOptions) &&
    (compilerOptions.paths !== undefined ||
      compilerOptions.baseUrl !== undefined)
    ? cannotInspect("sets paths or baseUrl")
    : undefined;
}

/** The issue of a shipped file that is not code. */
function textIssue(root: string, path: string): string | undefined {
  try {
    return NAMES_TEST_ONLY.test(readSource(root, path)) ? NAMED : undefined;
  } catch (error) {
    return unreadable(error);
  }
}

/** The issue of one shipped or configuration file, if it has one. */
function issueOf(
  tree: Tree,
  path: string,
  sourceAt: (path: string) => Source,
): string | undefined {
  if (/^tsconfig[^/]*\.json$/u.test(path))
    return aliasIssue(tree.realRoot, path);
  if (!isShipped(path) || path.endsWith(".md")) return undefined;
  if (/\/tsconfig[^/]*\.json$/u.test(path))
    return aliasIssue(tree.realRoot, path);
  return CODE.test(path)
    ? issueFrom(path, sourceAt)
    : textIssue(tree.realRoot, path);
}

/**
 * Each shipped file that reaches a test-only module, or that loads something
 * in a form the check does not follow, itself or through a file it loads. A
 * scanned directory that is not there is an issue too. Throws when a package
 * manifest, the lockfile or a compiler configuration cannot be read.
 */
export function isolationIssues(root: string): {
  files: number;
  issues: string[];
} {
  const issues = SCANNED.filter((top) => !existsSync(join(root, top))).map(
    (top) => `${top}/: not found, so its imports were not checked`,
  );
  const tree = treeOf(root);
  const sources = new Map<string, Source>();
  const sourceAt = (path: string): Source => {
    const source = sources.get(path) ?? readNode(tree, path);
    sources.set(path, source);
    return source;
  };
  for (const path of tree.files) {
    const issue = issueOf(tree, path, sourceAt);
    if (issue !== undefined) issues.push(`${path}: ${issue}`);
  }
  const shipped = [...tree.files].filter((p) => CODE.test(p) && isShipped(p));
  return { files: shipped.length, issues: issues.sort() };
}
