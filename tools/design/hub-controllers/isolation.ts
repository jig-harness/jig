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
 *   type-only ones included, are followed, and so is
 *   `new Worker(new URL("./file.ts", import.meta.url), { … })` with no option
 *   but `workerData` and `transferList`. A file that starts one may name `URL`
 *   only to construct it or as a type, and `import.meta` only as the
 *   `import.meta.url` handed to a constructor. `node:worker_threads` may be
 *   imported for that, by the names in `THREAD_NAMES` and under no other name;
 * - a path is relative, a built-in, an installed package, or a workspace
 *   package's entry that its `exports` maps to one plain file. Subpath
 *   imports (`#name`), path aliases, conditional or wildcard exports, URLs and
 *   absolute paths are refused, and so is a page, which can load scripts,
 *   unless `type: "text"` makes it a string;
 * - a computed path, `require` and `createRequire` under any receiver,
 *   `import x = require(…)`, any other use of `Worker` and the modules in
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
/** What shipped code may import from `node:worker_threads`: `Worker`, whose uses are checked, and names that load nothing. */
const THREAD_NAMES = new Set([
  "MessageChannel",
  "MessagePort",
  "receiveMessageOnPort",
  "Worker",
  "workerData",
]);
/** The worker options that load nothing. */
const WORKER_OPTIONS = new Set(["transferList", "workerData"]);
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
  readonly files: ReadonlySet<string>;
  /** Each workspace package's directory and `exports`, by package name. */
  readonly workspaces: ReadonlyMap<string, readonly [string, unknown]>;
  readonly installed: ReadonlySet<string>;
}

const isFile = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** A file's text; one reached through a link is refused, because its imports resolve elsewhere. */
function readSource(root: string, path: string): string {
  const full = join(realpathSync(root), path);
  if (!isFile(full) || realpathSync(full) !== full)
    throw new UnreadableSource("a link, or not a regular file");
  return readFileSync(full, "utf8");
}

const readRecord = (root: string, path: string): Record<string, unknown> => {
  const doc: unknown = Bun.JSONC.parse(readSource(root, path));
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
  const files = new Set(repoFiles(root));
  const workspaces = new Map<string, readonly [string, unknown]>();
  for (const file of files) {
    if (!/^packages\/[^/]+\/package\.json$/u.test(file)) continue;
    const { name, exports } = readRecord(root, file);
    if (typeof name === "string") workspaces.set(name, [file, exports]);
  }
  const { packages } = files.has("bun.lock")
    ? readRecord(root, "bun.lock")
    : {};
  const installed = isRecord(packages) ? Object.keys(packages) : [];
  return {
    root,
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
  // The runtime lists a few built-ins, such as `node:sqlite`, only in full.
  return BUILTINS.has(builtin) ||
    BUILTINS.has(specifier) ||
    /^bun(?::|$)/u.test(specifier)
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

const STARTS_WORKER = cannotInspect("starts a worker");

const isNamed = (node: unknown, name: string): boolean =>
  isNode(node) && node.type === "Identifier" && node.name === name;

const nodesIn = (value: unknown): AstNode[] =>
  Array.isArray(value) ? value.filter(isNode) : [];

/** Whether an import takes only `THREAD_NAMES` from `node:worker_threads`, each under its own name. */
function importsThreads(node: AstNode, specifier: string): boolean {
  const names = nodesIn(node.specifiers);
  return (
    specifier === "node:worker_threads" &&
    node.type === "ImportDeclaration" &&
    names.length > 0 &&
    names.every(
      ({ type, imported, local }) =>
        type === "ImportSpecifier" &&
        isNode(imported) &&
        isNode(local) &&
        imported.name === local.name &&
        THREAD_NAMES.has(String(local.name)),
    )
  );
}

/** Whether `node` names `Worker` where nothing else can start one: its import, a type, or the `new` that `workerPath` reads. */
const isPlainWorker = (node: AstNode, parent: AstNode | undefined): boolean =>
  parent?.type === "ImportSpecifier" ||
  parent?.type === "TSTypeReference" ||
  (parent?.type === "NewExpression" && parent.callee === node);

/** Whether `node` names `URL` where it can't give the name another meaning. */
const isPlainUrl = (node: AstNode, parent: AstNode | undefined): boolean =>
  parent?.type === "TSTypeReference" ||
  (parent?.type === "NewExpression" && parent.callee === node);

const isImportMetaUrl = (node: AstNode | undefined): boolean =>
  node?.type === "MemberExpression" &&
  isNode(node.object) &&
  node.object.type === "MetaProperty" &&
  node.computed !== true &&
  isNamed(node.property, "url");

/** Whether `node` is `import.meta` where it could get another `url`: anywhere but as the `import.meta.url` that a `new` takes. */
const isLooseMeta = (node: AstNode, parent: AstNode | undefined): boolean =>
  isImportMetaUrl(node)
    ? parent?.type !== "NewExpression"
    : node.type === "MetaProperty" &&
      isNamed(node.property, "meta") &&
      !isImportMetaUrl(parent);

const isPlainOption = ({ type, key, computed }: AstNode): boolean =>
  type === "Property" &&
  computed !== true &&
  isNode(key) &&
  WORKER_OPTIONS.has(String(key.name ?? key.value));

/** The literal relative path of the file a `new Worker(…)` starts, unless its form or an option could load another. */
function workerPath(node: AstNode): string | undefined {
  const [url, options, ...rest] = nodesIn(node.arguments);
  if (url?.type !== "NewExpression" || !isNamed(url.callee, "URL"))
    return undefined;
  const [path, base] = nodesIn(url.arguments);
  const specifier = path === undefined ? null : literalText(path);
  const plain =
    rest.length === 0 &&
    isImportMetaUrl(base) &&
    (options === undefined ||
      (options.type === "ObjectExpression" &&
        nodesIn(options.properties).every(isPlainOption)));
  return plain && specifier !== null && /^\.{1,2}\//u.test(specifier)
    ? specifier
    : undefined;
}

/** The loading form `node` is that the check does not follow, if it is one. */
function refusedForm(
  node: AstNode,
  parent: AstNode | undefined,
  ownRequire: boolean,
): string | undefined {
  if (node.type === "TSExternalModuleReference")
    return cannotInspect("loads a module with require");
  if (node.type === "Identifier" && node.name === "Worker")
    return isPlainWorker(node, parent) ? undefined : STARTS_WORKER;
  if (!namesLoader(node, parent) || (ownRequire && isOwnRequire(node, parent)))
    return undefined;
  return cannotInspect("uses require or createRequire");
}

const childNodes = (node: AstNode): AstNode[] =>
  Object.entries(node)
    .flatMap(([key, value]): unknown[] => (key === "parent" ? [] : [value]))
    .flat()
    .filter(isNode);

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

/** What one parsed file loads, and the first thing in it the check refuses. */
function sourceOf(tree: Tree, from: string, program: AstNode): Source {
  const loads: string[] = [];
  let problem: string | undefined;
  const ownRequire = declaresRequire(program);
  const load = (node: AstNode): void => {
    if (!isNode(node.source)) return;
    const specifier = literalText(node.source);
    if (specifier !== null && importsThreads(node, specifier)) return;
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
  const start = (node: AstNode): void => {
    const path = workerPath(node);
    const to = path === undefined ? undefined : localFile(tree, from, path);
    if (to === undefined) problem ??= STARTS_WORKER;
    else loads.push(to);
  };
  let startsWorker = false;
  let movesBase = false;
  const visit = (node: AstNode, parent?: AstNode): void => {
    if (node.type === "NewExpression" && isNamed(node.callee, "Worker")) {
      startsWorker = true;
      start(node);
    }
    movesBase ||=
      isLooseMeta(node, parent) ||
      (isNamed(node, "URL") && !isPlainUrl(node, parent)) ||
      literalText(node) === "URL";
    if (SOURCED.has(node.type)) load(node);
    else {
      problem ??= refusedForm(node, parent, ownRequire);
      if (NAMES_TEST_ONLY.test(textOf(node))) problem ??= NAMED;
    }
    for (const child of childNodes(node)) visit(child, node);
  };
  visit(program);
  if (startsWorker && movesBase) problem ??= STARTS_WORKER;
  return { loads, ...(problem === undefined ? {} : { problem }) };
}

function readNode(tree: Tree, path: string): Source {
  try {
    const text = readSource(tree.root, path);
    const parsed = parseSync(path, text, { sourceType: "unambiguous" });
    if (parsed.errors.length > 0)
      throw new UnreadableSource("it does not parse");
    return sourceOf(tree, path, parsed.program as unknown as AstNode);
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
  if (/^tsconfig[^/]*\.json$/u.test(path)) return aliasIssue(tree.root, path);
  if (!isShipped(path) || path.endsWith(".md")) return undefined;
  if (/\/tsconfig[^/]*\.json$/u.test(path)) return aliasIssue(tree.root, path);
  return CODE.test(path)
    ? issueFrom(path, sourceAt)
    : textIssue(tree.root, path);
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
