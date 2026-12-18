// Kept code does not import the areas the hosted-hub program retires.
//
// The local skills (`do-item`, `drive-pr`, `followup`, `audit`), `gc`, `budget`
// and the delivery tooling are code the program keeps; the dispatcher, the hub,
// `send`, `ask`, `worker`, the dispatcher's notice channel and the root
// dashboard are code it deletes, one area at a time. While kept code imports a
// retiring area, deleting the area breaks the kept code. This check fails
// when a file outside the retiring areas imports one, unless the allow list
// names the edge and the item that removes it.
//
// The allow list (`retiring-boundary-allow.txt` beside this script) holds one
// edge per line, `<importing file> -> <imported file> #<item>`, under `#`
// lines giving the reason. A line with no item, an item that is not one of
// `REMOVING_ITEMS`, an edge that no longer exists, or an edge listed twice
// is itself a finding, so the list only shrinks. The dispatcher's area
// deletion removes this check with the list.
//
// The check parses each source file and reads the imports it finds: `import …
// from`, `export … from`, `import(…)`, type `import(…)`, `require(…)` and
// `mock.module(…)` with a relative literal path. A path the code assembles at
// run time is not seen, and a source file that does not parse, or that is a
// link, stops the check (exit 2) rather than pass unread.
//
// Exit 1 on a finding, 2 when it cannot check.
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parseSync } from "oxc-parser";
import { cli } from "../lib/cli.ts";
import { readRegularFile, repoFiles } from "../lib/files.ts";
import {
  couldNotCheck,
  type Finding,
  type ReasonedEntry,
  reasonedEntries,
  reportFindings,
} from "../lib/findings.ts";
import { type AstNode, isNode } from "./check-throws.ts";

const RULE = "retiring-boundary";
const ALLOW_RULE = "retiring-boundary-allowlist";
export const ALLOW_FILE = "scripts/retiring-boundary-allow.txt";

/** The areas the program deletes: code outside them must not import them. */
export const RETIRING_AREAS = [
  "plugin/dispatch/",
  "plugin/chat/",
  "plugin/hub/",
  "plugin/send/",
  "plugin/ask/",
  "plugin/worker/",
  "dashboard/",
];

/** The items that remove an allowed edge, by the area or the untangle step they belong to. */
export const REMOVING_ITEMS = [
  "#3651",
  "#3652",
  "#3653",
  "#3654",
  "#3655",
  "#3656",
  "#3657",
];

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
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
];

/** One import of a file: the path it names and its line. */
export interface Import {
  specifier: string;
  line: number;
}

/** The decoded text of a string literal or a template literal with no substitution, else `null`. */
function literalText(node: unknown): string | null {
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

/** The child nodes and lists of `node`, never its parent link. */
function childrenOf(node: AstNode): unknown[] {
  return Object.entries(node)
    .filter(
      ([key, v]) => key !== "parent" && typeof v === "object" && v !== null,
    )
    .map(([, v]) => v);
}

/** A source file the check cannot read or parse. */
class UnreadableSource extends Error {}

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
  const lineAt = lineFinder(text);
  const found: Import[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isNode(value)) return;
    const path = importedPath(value);
    if (path !== null && /^\.{1,2}\//.test(path[0]))
      found.push({ specifier: path[0], line: lineAt(path[1]) });
    childrenOf(value).forEach(visit);
  };
  visit(parsed.program);
  return found.sort((a, b) => a.line - b.line);
}

/** Whether a repository path is inside a retiring area. */
export function isRetiring(path: string): boolean {
  return RETIRING_AREAS.some((area) => path.startsWith(area));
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
  const base = posix.normalize(posix.join(dirname(from), specifier));
  for (const extension of EXTENSIONS) {
    const candidate = `${base}${extension}`;
    if (files.has(candidate)) return candidate;
  }
  for (const extension of EXTENSIONS.slice(1)) {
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

/** The edges of code outside the retiring areas into them. */
export function keptToRetiring(edges: readonly Edge[]): Edge[] {
  return edges.filter((e) => !isRetiring(e.from) && isRetiring(e.to));
}

/** One allowed edge and the item that removes it. */
interface Allowed {
  from: string;
  to: string;
  item: string;
  entry: ReasonedEntry;
}

const ALLOW_LINE = /^(.+?) -> (.+?)(?: (#\d+))?$/;

/** The allow list's lines as edges, with a finding for each that does not read. */
export function readAllowList(content: string): {
  allowed: Allowed[];
  problems: Finding[];
} {
  const allowed: Allowed[] = [];
  const problems: Finding[] = [];
  for (const entry of reasonedEntries(content)) {
    const at = { rule: ALLOW_RULE, file: ALLOW_FILE, line: entry.line };
    const match = ALLOW_LINE.exec(entry.text.trim());
    if (match === null) {
      problems.push({
        ...at,
        problem: `'${entry.text.trim()}' is not '<importing file> -> <imported file> #<item>'`,
        remedy: "write the entry in that form",
      });
      continue;
    }
    const [, from, to, item] = match as unknown as [
      string,
      string,
      string,
      string?,
    ];
    if (item === undefined || !REMOVING_ITEMS.includes(item)) {
      problems.push({
        ...at,
        problem: `${from} -> ${to} names ${item === undefined ? "no removing item" : `${item}, which removes no edge`}`,
        remedy: `end the entry with the item that removes the edge: ${REMOVING_ITEMS.join(", ")}`,
      });
      continue;
    }
    if (entry.reason.replace(/#\d+/g, "").replace(/[\s:;,.-]+/g, "") === "")
      problems.push({
        ...at,
        problem: `${from} -> ${to} is allowed without a reason`,
        remedy:
          "put a `#` line above the group saying why the edge remains and which work removes it",
      });
    allowed.push({ from, to, item, entry });
  }
  return { allowed, problems };
}

/** The findings for `kept` edges the allow list does not cover, and for entries that cover no edge. */
export function judge(kept: readonly Edge[], content: string): Finding[] {
  const { allowed, problems } = readAllowList(content);
  const findings: Finding[] = [...problems];
  const seen = new Set<string>();
  for (const a of allowed) {
    const key = `${a.from} -> ${a.to}`;
    const at = { rule: ALLOW_RULE, file: ALLOW_FILE, line: a.entry.line };
    if (seen.has(key))
      findings.push({
        ...at,
        problem: `${key} is listed twice`,
        remedy: "remove the repeated entry",
      });
    seen.add(key);
    if (!kept.some((e) => e.from === a.from && e.to === a.to))
      findings.push({
        ...at,
        problem: `${key} is not an import any more`,
        remedy: "remove the entry: the list only shrinks",
      });
  }
  const reported = new Set<string>();
  for (const edge of kept) {
    const key = `${edge.from} -> ${edge.to}`;
    if (seen.has(key) || reported.has(key)) continue;
    reported.add(key);
    findings.push({
      rule: RULE,
      file: edge.from,
      line: edge.line,
      problem: `imports ${edge.to}, which belongs to an area the hosted-hub program retires`,
      remedy:
        "move what this file needs into plugin/shared/ (or the skill's own scripts/lib/) and import it from there; an import that must remain until an area is deleted goes in scripts/retiring-boundary-allow.txt with the item that removes it",
    });
  }
  return findings;
}

/**
 * The files `roots` reach through imports, not following an edge for which
 * `skip` answers true, each with the file it was first reached from.
 */
export function closureOf(
  roots: readonly string[],
  edges: readonly Edge[],
  skip: (edge: Edge) => boolean = () => false,
): Map<string, string | null> {
  const outgoing = new Map<string, Edge[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  const reached = new Map<string, string | null>(roots.map((r) => [r, null]));
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (isRetiring(file)) continue;
    for (const edge of outgoing.get(file) ?? []) {
      if (skip(edge) || reached.has(edge.to)) continue;
      reached.set(edge.to, file);
      queue.push(edge.to);
    }
  }
  return reached;
}

/** The chain of files from a root to `file`, root first. */
export function chainTo(
  reached: ReadonlyMap<string, string | null>,
  file: string,
): string[] {
  const chain = [file];
  for (
    let from = reached.get(file) ?? null;
    from !== null;
    from = reached.get(from) ?? null
  )
    chain.unshift(from);
  return chain;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function checkRetiringBoundary(root = "."): number {
  if (!existsSync(join(root, ALLOW_FILE)))
    return couldNotCheck(RULE, `${ALLOW_FILE} is missing under ${root}`);
  let content: string;
  let edges: Edge[];
  try {
    content = readRegularFile(join(root, ALLOW_FILE));
    const paths = repoFiles(root);
    // The graph classifies a file by its own path, so a source file that is a
    // link would read as the area it sits in while reaching another.
    const linked = paths.find(
      (path) =>
        SOURCE.test(path) && lstatSync(join(root, path)).isSymbolicLink(),
    );
    if (linked !== undefined)
      return couldNotCheck(
        RULE,
        `${linked} is a link; replace it with a regular file`,
      );
    edges = importGraph(paths, (path) => readRegularFile(join(root, path)));
  } catch (error) {
    return couldNotCheck(RULE, messageOf(error));
  }
  const kept = keptToRetiring(edges);
  const findings = judge(kept, content);
  if (findings.length > 0) {
    reportFindings(findings);
    return 1;
  }
  const allowed = readAllowList(content).allowed.length;
  console.log(
    `${RULE}: OK — kept code imports a retiring area only through the ${allowed} allowed edges`,
  );
  return 0;
}

if (import.meta.main) cli(() => checkRetiringBoundary(process.argv[2]));
