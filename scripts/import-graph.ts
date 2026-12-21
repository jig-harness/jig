// The import graph of the repository's source files, shared by the checks that
// judge which file may import which.
//
// It parses each source file and reads the imports it finds: `import … from`,
// `export … from`, `import(…)`, type `import(…)`, `require(…)` and
// `mock.module(…)` with a relative literal path. A path the code assembles at
// run time is not seen, and a source file that does not parse, or that is a
// link, stops a check (exit 2) rather than pass unread.
import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { readRegularFile, repoFiles } from "../lib/files.ts";
import { type AstNode, isNode } from "./check-throws.ts";

export const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

// Bun's local ESM resolution order (bun.com/docs/runtime/module-resolution):
// the exact path, then the path with each extension appended, then the
// TypeScript remap of an explicit JavaScript extension.
const EXTENSIONS = [
  ".tsx",
  ".jsx",
  ".mts",
  ".ts",
  ".mjs",
  ".js",
  ".cts",
  ".cjs",
  ".json",
];

/** The TypeScript siblings Bun tries, in order, for an explicit JS extension. */
const REMAPPED: ReadonlyArray<readonly [string, readonly string[]]> = [
  [".js", [".ts", ".tsx"]],
  [".jsx", [".ts", ".tsx"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
];

/** One import of a file: the path it names and its line. */
export interface Import {
  specifier: string;
  line: number;
}

/** The decoded text of a string literal or a template literal with no substitution, else `null`. */
export function literalText(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (node.type === "TemplateLiteral") {
    const quasis = node.quasis;
    if (!Array.isArray(quasis) || quasis.length !== 1) return null;
    const cooked = (quasis[0] as { value?: { cooked?: unknown } }).value
      ?.cooked;
    return typeof cooked === "string" ? cooked : null;
  }
  return null;
}

const SOURCED = new Set([
  "ImportDeclaration",
  "ExportAllDeclaration",
  "ExportNamedDeclaration",
  "ImportExpression",
  "TSImportType",
]);

/** Whether `callee` is `require` or `mock.module`. */
function isLoader(callee: unknown): boolean {
  if (!isNode(callee)) return false;
  if (callee.type === "Identifier") return callee.name === "require";
  const object = callee.object;
  const property = callee.property;
  return (
    callee.type === "MemberExpression" &&
    isNode(object) &&
    object.name === "mock" &&
    isNode(property) &&
    property.name === "module"
  );
}

/** The node holding the module path an import-like `node` names, or `null`. */
function sourceOf(node: AstNode): unknown {
  if (SOURCED.has(node.type)) return node.source;
  if (node.type === "TSImportEqualsDeclaration") {
    const reference = node.moduleReference;
    return isNode(reference) && reference.type === "TSExternalModuleReference"
      ? reference.expression
      : null;
  }
  if (node.type === "CallExpression" && isLoader(node.callee))
    return Array.isArray(node.arguments) ? node.arguments[0] : null;
  return null;
}

/** The module path the node names and the offset of that path, or `null` when it is no import. */
function importedPath(node: AstNode): [string, number] | null {
  const source = sourceOf(node);
  const text = literalText(source);
  return text === null ? null : [text, (source as AstNode).start];
}

/** The 1-based line of an offset in `text`, by search over its line starts. */
function lineFinder(text: string): (offset: number) => number {
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1))
    lineStarts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((lineStarts[mid] as number) <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

const NEEDS_FULL_WALK = /\b(?:require|mock|declare)\b|import\s*\(|\\u/u;

const SKIP_KEYS = new Set(["parent", "type", "start", "end"]);

function walkObjectValues(
  value: unknown,
  visit: (node: AstNode) => void,
): void {
  if (Array.isArray(value)) {
    for (const item of value) walkObjectValues(item, visit);
    return;
  }
  if (!isNode(value)) return;
  visit(value);
  for (const key in value) {
    if (SKIP_KEYS.has(key)) continue;
    const child = value[key];
    if (typeof child === "object" && child !== null)
      walkObjectValues(child, visit);
  }
}

/** A source file the check cannot read or parse. */
export class UnreadableSource extends Error {}

/**
 * Every relative import of a file's source, with the line its path is on:
 * static imports and re-exports, `import(…)`, `require(…)` and
 * `mock.module(…)` and type `import(…)` whose path is a literal. Comments and strings holding
 * import-like text are not imports. Throws when the source does not parse,
 * because a tree recovered from errors could hide an import.
 */
export function importsOf(text: string, file = "source.ts"): Import[] {
  const parsed = parseSync(file, text, { sourceType: "unambiguous" });
  if (parsed.errors.length > 0)
    throw new UnreadableSource(parsed.errors.map((e) => e.message).join("; "));
  const hits: [string, number][] = [];
  const record = (node: AstNode): void => {
    const path = importedPath(node);
    if (path !== null && /^\.{1,2}\//.test(path[0])) hits.push(path);
  };
  const program = parsed.program as unknown as AstNode;
  if (!NEEDS_FULL_WALK.test(text)) {
    for (const statement of program.body as AstNode[])
      if (SOURCED.has(statement.type)) record(statement);
  } else {
    walkObjectValues(program, record);
  }
  if (hits.length === 0) return [];
  const lineAt = lineFinder(text);
  return hits
    .map(([specifier, offset]) => ({ specifier, line: lineAt(offset) }))
    .sort((a, b) => a.line - b.line);
}

/** An import resolved to the repository file it reaches. */
export interface Edge {
  from: string;
  to: string;
  line: number;
}

/** The file a relative `specifier` of `from` reaches among `files`, or `null`. */
export function resolveImport(
  from: string,
  specifier: string,
  files: ReadonlySet<string>,
): string | null {
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  if (files.has(base)) return base;
  for (const extension of EXTENSIONS) {
    const candidate = `${base}${extension}`;
    if (files.has(candidate)) return candidate;
  }
  for (const [fromExtension, siblings] of REMAPPED) {
    if (!base.endsWith(fromExtension)) continue;
    const stem = base.slice(0, -fromExtension.length);
    for (const extension of siblings) {
      const candidate = `${stem}${extension}`;
      if (files.has(candidate)) return candidate;
    }
  }
  for (const extension of EXTENSIONS) {
    const candidate = `${base}/index${extension}`;
    if (files.has(candidate)) return candidate;
  }
  return null;
}

/** The import graph of the source files `read` yields: every resolved edge. */
export function importGraph(
  paths: readonly string[],
  read: (path: string) => string,
): Edge[] {
  const files = new Set(paths);
  const edges: Edge[] = [];
  for (const path of paths) {
    if (!SOURCE.test(path)) continue;
    let imports: Import[];
    try {
      imports = importsOf(read(path), path);
    } catch (error) {
      throw new UnreadableSource(`${path}: ${messageOf(error)}`);
    }
    for (const { specifier, line } of imports) {
      const to = resolveImport(path, specifier, files);
      if (to !== null) edges.push({ from: path, to, line });
    }
  }
  return edges;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a path's link hides code from the graph: a source file's link, or a link to a directory or to nothing. */
function linkedPath(root: string, path: string): boolean {
  if (!lstatSync(join(root, path)).isSymbolicLink()) return false;
  if (SOURCE.test(path)) return true;
  const target = statSync(join(root, path), { throwIfNoEntry: false });
  return target === undefined || !target.isFile();
}

const graphCache = new AsyncLocalStorage<Map<string, Edge[]>>();

/**
 * Memoize `repositoryGraph()` across the checks invoked within `run`.
 * Outside this scope `repositoryGraph()` reads live state from disk.
 */
export function withImportGraphCache<T>(run: () => T): T {
  if (graphCache.getStore() !== undefined) return run();
  return graphCache.run(new Map<string, Edge[]>(), run);
}

/**
 * The import graph of the repository under `root`, or the reason it cannot be
 * read: a source file that is a link would read as the area it sits in while
 * reaching another, and a link to a directory or to nothing would hide the
 * tree behind it from the walk, so either stops the check.
 */
export function repositoryGraph(root: string): Edge[] {
  const cache = graphCache.getStore();
  const key = resolve(root);
  const cached = cache?.get(key);
  if (cached !== undefined) return [...cached];
  const paths = repoFiles(root, { everyEntry: true });
  const linked = paths.find((path) => linkedPath(root, path));
  if (linked !== undefined)
    throw new UnreadableSource(
      `${linked} is a link; replace it with a regular file or directory`,
    );
  const edges = importGraph(paths, (path) => readRegularFile(join(root, path)));
  cache?.set(key, edges);
  return [...edges];
}
