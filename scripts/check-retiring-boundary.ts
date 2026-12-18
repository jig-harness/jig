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
// This is a text check of static imports: `import … from`, `export … from`,
// `import(…)`, `require(…)` and `mock.module(…)` with a relative path. A path
// the code assembles at run time is not seen.
//
// Exit 1 on a finding, 2 when it cannot check.
import { existsSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { cli } from "../lib/cli.ts";
import { readRegularFile, repoFiles } from "../lib/files.ts";
import {
  couldNotCheck,
  type Finding,
  type ReasonedEntry,
  reasonedEntries,
  reportFindings,
} from "../lib/findings.ts";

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

const SOURCE = /\.(?:[cm]?ts|tsx|[cm]?js)$/;
const EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];

/** A relative module path after `from`, `import`, `require(` or `mock.module(`. */
const SPECIFIER =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bmock\.module\(\s*)(["'])(\.{1,2}\/[^"'\n]*)\1/g;

/** One import of a file: the path it names and its line. */
export interface Import {
  specifier: string;
  line: number;
}

/** Every relative import of a file's text, with the line it is on. */
export function importsOf(text: string): Import[] {
  const found: Import[] = [];
  const lines = text.split("\n");
  // A construct split over lines (`import {\n a,\n} from "x"`) names its path
  // on the last line, so read the text as a whole and place each match.
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  for (const match of text.matchAll(SPECIFIER)) {
    const at = match.index ?? 0;
    let line = starts.findIndex((start) => start > at);
    line = line === -1 ? lines.length : line;
    found.push({ specifier: match[2] as string, line });
  }
  return found;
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
    for (const { specifier, line } of importsOf(read(path))) {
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

const ALLOW_LINE = /^(\S+) -> (\S+)(?: (#\d+))?$/;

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
    if (entry.reason === "")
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

export function checkRetiringBoundary(root = "."): number {
  if (!existsSync(join(root, ALLOW_FILE)))
    return couldNotCheck(RULE, `${ALLOW_FILE} is missing under ${root}`);
  const reason = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  let content: string;
  let edges: Edge[];
  try {
    content = readRegularFile(join(root, ALLOW_FILE));
    const paths = repoFiles(root);
    edges = importGraph(paths, (path) => readRegularFile(join(root, path)));
  } catch (error) {
    return couldNotCheck(RULE, reason(error));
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
