// Every record the plugin keeps is registered in the records registry
// (`plugin/shared/records/registry.ts`, the view a person reads is
// `plugin/RECORDS.md`). The registry declares; this gate derives. Under
// `plugin/` and the harness's skill and marketplace code, outside
// `__tests__/`, `fixtures/` and
// `vendor/`, it finds:
//
// - every hidden-marker literal in the code: `<!--` followed by a name, in a
//   TypeScript or JavaScript file, on a line that is not a comment line (one
//   that starts with `//`, `/*` or `*`). Between `<!--` and the name it reads
//   spaces and a regular expression's `\s*`, written once or escaped in a
//   string. A name a template splices in (`<!-- ${NAME}`) is read through a
//   constant the same file declares as a string literal; a name assembled at
//   run time any other way is not seen, and neither is a marker on a line of
//   a template string that starts with `*`;
// - every family the drive's state library tags a state-file pattern with
//   (`family: "<name>"` in `packages/harness/src/skills/drive-pr/lib/state/`), so
//   a new pattern either joins a registered family or registers its own;
// - SQLite CREATE TABLE declarations in source string literals, read as SQL
//   tokens with cooked escapes decoded and String.raw escapes preserved. Source
//   comments, SQL comments and SQL quoted values cannot start declarations. Recognized
//   headers with unsupported names are findings, never omissions;
// - Drizzle table declarations, `sqliteTable("<name>", …)` on a line that is
//   not a comment line (the hub's schema): a call whose first argument is
//   not a string literal is a finding, never an omission. Only that name is
//   read: `sqliteTable` imported under another name, or a table declared
//   through `sqliteTableCreator`, escapes the scanner, so the hub's schema
//   declares its tables with `sqliteTable` itself.
//
// Each must be a registered kind's marker, state family or table, or a
// marker the registry lists as not a record (a generated file's banner, a
// waiver a person writes). A marker matches when the literal's text starts
// with it and the next character cannot continue a name. The registry's own
// entries must still be found: a registered marker, family or table that no
// code names any more, or a kind whose owner is not a file under `plugin/`
// (or, written `harness:<path>`, under `packages/harness/src/`), is a
// finding too, so the registry cannot keep a kind that is gone.
//
// This checks source text without evaluating expressions or assembling strings.
// Marker matching does not lex comments: a marker in a trailing comment after
// code is reported like one in a string.
//
// Exit 1 on a finding, 2 when it cannot check (no `plugin/` directory, or a
// file in scope unreadable).
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { cli } from "../lib/cli.ts";
import { readRegularFile, repoFiles } from "../lib/files.ts";
import { parseSync } from "oxc-parser";
import { type AstNode, isNode } from "./check-throws.ts";
import { sqlTables } from "./records-sql.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import {
  NOT_RECORDS,
  type NotARecord,
  RECORD_KINDS,
  type RecordKind,
} from "../plugin/shared/records/registry.ts";

const RULE = "records-registry";
const REGISTRY = "plugin/shared/records/registry.ts";
const REMEDY = `register the record in the records registry, in the module for its medium beside ${REGISTRY} (its medium, owner, where it lives, its version and its meaning), and add it to plugin/RECORDS.md`;

/** The drive's state library, whose patterns carry their family. */
export const STATE_LIBRARY = "packages/harness/src/skills/drive-pr/lib/state/";

/** Source roots for the plugin and the code moved into the standalone harness. */
const PLUGIN_ROOT = "plugin";
const HARNESS_ROOT = "packages/harness/src";
const HARNESS_OWNER = "harness:";
const ROOTS = [
  `${PLUGIN_ROOT}/`,
  `${HARNESS_ROOT}/skills/`,
  `${HARNESS_ROOT}/shared/`,
  `${HARNESS_ROOT}/plugin-tools/`,
];

const CODE = /\.(?:[cm]?ts|[cm]?js)$/;

/** Whether the gate reads a repository path. */
export function inScope(path: string): boolean {
  if (!ROOTS.some((r) => path.startsWith(r)) || !CODE.test(path)) return false;
  const parts = path.split("/");
  return !["__tests__", "fixtures", "vendor"].some((p) => parts.includes(p));
}

/** What the code names, each where it is named. */
export interface Named {
  what: "marker" | "family" | "table";
  /** The marker's text as written after `<!--`, or the family's or table's name. */
  text: string;
  file: string;
  line: number;
  /** A declaration whose name cannot be classified by this text scanner. */
  unclassified?: boolean;
}

const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
/** `<!--`, then spaces and `\s*` (escaped once in a string), up to the name. */
const MARKER_OPEN = /<!--(?:[ \t]|\\{1,2}s[*+?]?)*/g;
const SPLICE = /^\$\{([A-Za-z_$][\w$]*)\}/;
const FAMILY = /\bfamily:\s*"([a-z][a-z0-9-]*)"/g;
const NAME_START = /^[A-Za-z]/;
/** A Drizzle table declaration's call, up to its first argument. */
const DRIZZLE_TABLE = /\bsqliteTable\s*\(\s*/g;
/** A string literal naming a table, at the start of a call's arguments. */
const TABLE_LITERAL = /^(["'`])([A-Za-z_][\w]*)\1/;

/** The string constants a file declares, by name. */
function constants(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of text.matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(["'`])([^"'`$\\\n]*)\2/g,
  ))
    found.set(m[1] as string, m[3] as string);
  return found;
}

/**
 * The text after one `<!--` opening, with a spliced constant read through;
 * `null` when it names nothing the gate can read.
 */
function markerText(rest: string, consts: Map<string, string>): string | null {
  const splice = SPLICE.exec(rest);
  let text = rest;
  if (splice !== null) {
    const value = consts.get(splice[1] as string);
    if (value === undefined) return null;
    text = value.replace(/^<!--\s*/, "") + rest.slice(splice[0].length);
  }
  return NAME_START.test(text) ? text : null;
}

/** The marker texts on one source line. */
function markersOn(source: string, consts: Map<string, string>): string[] {
  return [...source.matchAll(MARKER_OPEN)].flatMap((m) => {
    const text = markerText(source.slice((m.index ?? 0) + m[0].length), consts);
    return text === null ? [] : [text];
  });
}

/** The first capture of every match of `pattern` on a line. */
function captures(source: string, pattern: RegExp): string[] {
  return [...source.matchAll(pattern)].map((m) => m[1] as string);
}

/** Every node under `node`, with its parents' children visited in source order. */
function visit(node: unknown, each: (node: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) visit(child, each);
    return;
  }
  if (!isNode(node)) return;
  each(node);
  for (const value of Object.values(node)) visit(value, each);
}

/** The callee's name when it is `sqliteTable` or `<object>.sqliteTable`. */
function isSqliteTableCall(callee: unknown): boolean {
  if (!isNode(callee)) return false;
  if (callee.type === "Identifier") return callee.name === "sqliteTable";
  return (
    callee.type === "MemberExpression" &&
    callee.computed !== true &&
    isNode(callee.property) &&
    callee.property.name === "sqliteTable"
  );
}

/** The cooked text of a template literal with no substitutions, else `null`. */
function plainTemplateText(node: AstNode): string | null {
  if (node.type !== "TemplateLiteral") return null;
  if (!Array.isArray(node.expressions) || node.expressions.length !== 0)
    return null;
  const quasi = Array.isArray(node.quasis) ? node.quasis[0] : undefined;
  const value = isNode(quasi) ? (quasi as { value?: unknown }).value : null;
  if (typeof value !== "object" || value === null) return null;
  const cooked = (value as { cooked?: unknown }).cooked;
  return typeof cooked === "string" ? cooked : null;
}

/** The table name a `sqliteTable` call's first argument gives: a string or a plain template literal; else `null`. */
function tableNameOf(first: unknown): string | null {
  if (!isNode(first)) return null;
  if (first.type === "Literal")
    return typeof first.value === "string" ? first.value : null;
  return plainTemplateText(first);
}

/**
 * The tables a file declares through Drizzle's `sqliteTable`, each by its
 * name or as unclassified: calls found in the parsed file, so text inside a
 * string or a comment declares nothing. A file that does not parse is read
 * by pattern instead, which can only over-claim a table, never miss one.
 */
function drizzleTables(
  path: string,
  text: string,
): Array<{ name: string | null; line: number }> {
  if (!text.includes("sqliteTable")) return [];
  const lineAt = (offset: number) => text.slice(0, offset).split("\n").length;
  const parsed = /\.[cm]?[jt]sx?$/.test(path)
    ? parseSync(path, text, { sourceType: "module" })
    : null;
  if (parsed === null || parsed.errors.length > 0) {
    const lines = text.split("\n");
    return [...text.matchAll(DRIZZLE_TABLE)].flatMap((m) => {
      const at = m.index ?? 0;
      const line = lineAt(at);
      if (COMMENT_LINE.test(lines[line - 1] ?? "")) return [];
      const literal = TABLE_LITERAL.exec(text.slice(at + m[0].length));
      return [{ name: literal?.[2] ?? null, line }];
    });
  }
  const found: Array<{ name: string | null; line: number }> = [];
  visit(parsed.program, (node) => {
    if (node.type !== "CallExpression" || !isSqliteTableCall(node.callee))
      return;
    const first = Array.isArray(node.arguments) ? node.arguments[0] : undefined;
    const name = tableNameOf(first);
    found.push({ name, line: lineAt(node.start) });
  });
  return found;
}

export interface NamedInOptions {
  /** Skip scans that cannot match a file's text. Default: `true`. */
  prefilter?: boolean;
}

/** Markers and drive-state families on one non-comment line. */
function namedOnLine(
  source: string,
  at: { file: string; line: number },
  consts: Map<string, string>,
  scanMarkers: boolean,
  family: boolean,
  prefilter: boolean,
): Named[] {
  const found: Named[] = [];
  if (scanMarkers && (!prefilter || source.includes("<!--")))
    for (const text of markersOn(source, consts))
      found.push({ what: "marker", text, ...at });
  if (family && (!prefilter || source.includes("family:")))
    for (const text of captures(source, FAMILY))
      found.push({ what: "family", text, ...at });
  return found;
}

/** Markers and drive-state families on non-comment lines of one file. */
function lineNamed(
  path: string,
  text: string,
  family: boolean,
  prefilter: boolean,
): Named[] {
  const scanMarkers = !prefilter || text.includes("<!--");
  if (!scanMarkers && !family) return [];
  const consts =
    scanMarkers && (!prefilter || text.includes("${"))
      ? constants(text)
      : new Map<string, string>();
  const named: Named[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const source = lines[index] as string;
    if (COMMENT_LINE.test(source)) continue;
    named.push(
      ...namedOnLine(
        source,
        { file: path, line: index + 1 },
        consts,
        scanMarkers,
        family,
        prefilter,
      ),
    );
  }
  return named;
}

/** SQLite and Drizzle table declarations in one file. */
function tableNamed(path: string, text: string, prefilter: boolean): Named[] {
  return [...sqlTables(text, { prefilter }), ...drizzleTables(path, text)].map(
    ({ name, line }) => ({
      what: "table",
      text: name ?? "unclassified table declaration",
      ...(name === null ? { unclassified: true } : {}),
      file: path,
      line,
    }),
  );
}

/** The markers, families and tables one file names. */
export function namedIn(
  path: string,
  text: string,
  options: NamedInOptions = {},
): Named[] {
  const prefilter = options.prefilter ?? true;
  return [
    ...lineNamed(path, text, path.startsWith(STATE_LIBRARY), prefilter),
    ...tableNamed(path, text, prefilter),
  ];
}

/** Whether marker text `text` opens with `marker`, the next character unable to continue a name. */
export function opensWithMarker(text: string, marker: string): boolean {
  if (!text.startsWith(marker)) return false;
  return !/^(?:[\w-]|:[\w-])/.test(text.slice(marker.length));
}

/** The leading name of marker text, for a finding. */
function nameOf(text: string): string {
  return /^[A-Za-z][\w-]*(?::[\w.-]+)*/.exec(text)?.[0] ?? text;
}

function covers(kind: RecordKind, n: Named): boolean {
  if (n.unclassified) return false;
  if (n.what === "marker")
    return (kind.markers ?? []).some((m) => opensWithMarker(n.text, m));
  if (n.what === "family") return kind.stateFamily === n.text;
  return kind.table === n.text;
}

/** One finding per name the code uses that the registry does not hold. */
function unregistered(
  named: Named[],
  kinds: readonly RecordKind[],
  notRecords: readonly NotARecord[],
): Finding[] {
  return named
    .filter(
      (n) =>
        !kinds.some((k) => covers(k, n)) &&
        !(
          n.what === "marker" &&
          notRecords.some((r) => opensWithMarker(n.text, r.marker))
        ),
    )
    .map((n) => ({
      rule: RULE,
      file: n.file,
      line: n.line,
      problem: n.unclassified
        ? "cannot classify this table declaration; use a literal unqualified table name or extend the scanner"
        : n.what === "marker"
          ? `the hidden marker ${JSON.stringify(nameOf(n.text))} is in no registered record kind`
          : n.what === "family"
            ? `the drive state family ${JSON.stringify(n.text)} is in no registered record kind`
            : `the table ${JSON.stringify(n.text)} is in no registered record kind`,
      remedy:
        n.what === "marker"
          ? `${REMEDY}; a marker that is not a record (a generated file's banner, a person's waiver) goes in NOT_RECORDS with why`
          : REMEDY,
    }));
}

/** Whether the code names a marker opening with `marker`. */
function markerNamed(named: Named[], marker: string): boolean {
  return named.some(
    (n) => n.what === "marker" && opensWithMarker(n.text, marker),
  );
}

/** Whether the code names the family or table `text`. */
function nameNamed(
  named: Named[],
  what: "family" | "table",
  text: string | undefined,
): boolean {
  return (
    text === undefined || named.some((n) => n.what === what && n.text === text)
  );
}

/** Where an owner's path starts, and the path from there: `harness:` is the standalone harness's source, the rest `plugin/`. */
function ownerPath(owner: string): { base: string; path: string } {
  return owner.startsWith(HARNESS_OWNER)
    ? { base: HARNESS_ROOT, path: owner.slice(HARNESS_OWNER.length) }
    : { base: PLUGIN_ROOT, path: owner };
}

/** A regular owning file, with lexical and real paths contained in the directory its path starts at. */
function ownerFault(root: string, owner: string): string | null {
  const at = ownerPath(owner);
  const inside = (base: string, path: string) => {
    const rel = relative(base, path);
    return (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel)
    );
  };
  try {
    const base = resolve(root, at.base);
    const file = resolve(base, at.path);
    return inside(base, file) &&
      inside(realpathSync(base), realpathSync(file)) &&
      statSync(file).isFile()
      ? null
      : `is not a regular file under ${at.base}/`;
  } catch (error) {
    return `cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** What one registry entry claims that the code no longer has. */
function goneFrom(root: string, named: Named[], kind: RecordKind): string[] {
  const name = kind.name;
  const fault = ownerFault(root, kind.owner);
  const owner = ownerPath(kind.owner);
  return [
    ...(kind.markers ?? [])
      .filter((marker) => !markerNamed(named, marker))
      .map(
        (marker) =>
          `${name}'s marker ${JSON.stringify(marker)} is in no code under ${ROOTS.join(" or ")}`,
      ),
    ...(nameNamed(named, "family", kind.stateFamily)
      ? []
      : [
          `${name}'s state family ${JSON.stringify(kind.stateFamily)} tags no pattern in ${STATE_LIBRARY}`,
        ]),
    ...(nameNamed(named, "table", kind.table)
      ? []
      : [
          `${name}'s table ${JSON.stringify(kind.table)} is created by no code under ${ROOTS.join(" or ")}`,
        ]),
    ...(fault === null
      ? []
      : [
          `${name}'s ${kind.foreign === undefined ? "owner" : "reader"} ${owner.base}/${owner.path} ${fault}`,
        ]),
  ];
}

/** One finding per registry entry nothing in the code names any more. */
function stale(
  root: string,
  named: Named[],
  kinds: readonly RecordKind[],
  notRecords: readonly NotARecord[],
): Finding[] {
  const problems = [
    ...kinds.flatMap((kind) => goneFrom(root, named, kind)),
    ...notRecords
      .filter((entry) => !markerNamed(named, entry.marker))
      .map(
        (entry) =>
          `the marker ${JSON.stringify(entry.marker)} listed as not a record is in no code under ${ROOTS.join(" or ")}`,
      ),
  ];
  return problems.map((problem) => ({
    rule: RULE,
    file: REGISTRY,
    problem,
    remedy:
      "remove the entry, or correct it to what the code now names; then update plugin/RECORDS.md",
  }));
}

/** Every finding for the code under `root`, against a registry. */
export function findings(
  root: string,
  named: Named[],
  kinds: readonly RecordKind[] = RECORD_KINDS,
  notRecords: readonly NotARecord[] = NOT_RECORDS,
): Finding[] {
  return [
    ...unregistered(named, kinds, notRecords),
    ...stale(root, named, kinds, notRecords),
  ];
}

export function checkRecordsRegistry(root = "."): number {
  if (
    !existsSync(join(root, "plugin")) ||
    !statSync(join(root, "plugin")).isDirectory()
  )
    return couldNotCheck(RULE, `no plugin/ directory under ${root}`);
  const reason = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  let paths: string[];
  try {
    paths = repoFiles(root).filter(inScope);
  } catch (error) {
    return couldNotCheck(RULE, reason(error));
  }
  const named: Named[] = [];
  for (const path of paths) {
    try {
      named.push(...namedIn(path, readRegularFile(join(root, path))));
    } catch (error) {
      return couldNotCheck(RULE, `${path}: ${reason(error)}`);
    }
  }
  const found = findings(root, named);
  if (found.length) {
    reportFindings(found);
    return 1;
  }
  const count = (what: Named["what"]) =>
    new Set(named.filter((n) => n.what === what).map((n) => n.text)).size;
  console.log(
    `${RULE}: OK — ${paths.length} code files; every hidden marker (${count("marker")} literal forms), drive state family (${count("family")}) and table (${count("table")}) they name is registered, and every registered one is still named`,
  );
  return 0;
}
if (import.meta.main) cli(() => checkRecordsRegistry(process.argv[2]));
