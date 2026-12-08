// Whether a test bun names still exists in the source: the check that keeps
// the nightly baseline (baseline.ts) from naming tests that are gone. A
// test's full name is its `describe` titles and its own, joined by ` > `.
// Each title must be declared, as the first argument of a `describe`, `test`
// or `it` call, in the test file or in a file it imports, directly or not,
// by a relative path, since shared suites declare tests for the files that
// import them. The files are parsed, so a string that only looks like a
// title (an assertion's expected text, a fixture, a comment) never counts,
// and the name's last title must be a test's while the titles before it are
// blocks'. A declaration is a call to `describe`, `test` or `it`, to one of
// their modifiers (`test.skip`, `test.if(…)`, `describe.each(…)` and the
// rest), or to a name the file binds to one: an aliased import from
// `bun:test`, or a constant such as `const localTest = cond ? test.skip :
// test`. A title written with placeholders (a template literal's `${…}`,
// `test.each`'s `%s`, `%p` and the rest, or `$name` for a row's field)
// matches any text in their place. A title that is computed some other way,
// by concatenation or a parameter say, cannot be found, so its entry is
// reported: the remedy is to name the test with a literal.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseSync } from "oxc-parser";
import { UNNAMED } from "./baseline.ts";

/** Titles with their placeholders as wildcards. */
export interface Literals {
  plain: Set<string>;
  patterns: RegExp[];
}

/** The titles a source declares: its blocks' and its tests'. */
export interface Declared {
  blocks: Literals;
  tests: Literals;
}

const emptyLiterals = (): Literals => ({ plain: new Set(), patterns: [] });
const emptyDeclared = (): Declared => ({
  blocks: emptyLiterals(),
  tests: emptyLiterals(),
});

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `test.each`'s placeholders: printf-style, `%#` the row's index, `$field` a row's value. */
const EACH_PLACEHOLDER = /%[spdifjo#]|\$[A-Za-z_][\w.]*/;

/** The fewest characters outside placeholders a literal needs to count as a title. */
const MIN_FIXED_TEXT = 8;

/** Record one title's parts as a plain title, or as a pattern when it has placeholders. */
function record(parts: string[], into: Literals): void {
  if (!parts.length) return;
  const whole = parts.join("");
  if (parts.length === 1 && !EACH_PLACEHOLDER.test(whole)) {
    into.plain.add(whole);
    return;
  }
  const fixed = parts.map((part) => part.split(EACH_PLACEHOLDER));
  // A title that is mostly placeholders would match any name.
  if (fixed.flat().join("").trim().length < MIN_FIXED_TEXT) return;
  const pattern = fixed
    .map((pieces) => pieces.map(escapeRegex).join("[^]*"))
    .join("[^]*");
  into.patterns.push(new RegExp(`^${pattern}$`));
}

/** What the oxc tree holds that the walk reads. */
interface AstNode {
  type: string;
  [key: string]: unknown;
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

/** A node's child nodes, in source order. */
const childrenOf = (node: AstNode): AstNode[] =>
  Object.entries(node)
    .filter(([key]) => key !== "parent")
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter(isNode);

function walk(node: AstNode, visit: (node: AstNode) => void): void {
  visit(node);
  for (const child of childrenOf(node)) walk(child, visit);
}

const identifier = (node: unknown): string | undefined =>
  isNode(node) && node.type === "Identifier" ? String(node.name) : undefined;

/** The string a literal node spells, as its text split around each `${…}`; none for any other node. */
function literalParts(node: unknown): string[] | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string")
    return [node.value];
  if (node.type !== "TemplateLiteral" || !Array.isArray(node.quasis))
    return undefined;
  return (node.quasis as AstNode[]).map((quasi) => {
    const value = quasi.value as { cooked?: string | null; raw: string };
    return value.cooked ?? value.raw;
  });
}

/** What a test-declaring function declares. */
type Kind = "block" | "test";

/** bun's test-declaring functions, as `bun:test` exports them and as globals. */
const DECLARERS: Record<string, Kind> = {
  describe: "block",
  test: "test",
  it: "test",
};

/** The modifiers a declarer carries, each declaring what the declarer does: `test.skip`, `test.if(…)`, `describe.each(…)`. */
const MODIFIERS = new Set([
  "skip",
  "only",
  "todo",
  "if",
  "skipIf",
  "todoIf",
  "each",
  "failing",
  "concurrent",
  "serial",
]);

type Bound = ReadonlyMap<string, Kind>;

/** How each kind of callee node can declare: by the node it stands for. */
const THROUGH: Record<
  string,
  (node: AstNode, bound: Bound) => Kind | undefined
> = {
  Identifier: (node, bound) => bound.get(String(node.name)),
  // A modifier of a declarer: `test.skip`, `describe.each`.
  MemberExpression: (node, bound) => {
    const property = identifier(node.property);
    if (node.computed || !property || !MODIFIERS.has(property)) return;
    return declares(node.object, bound);
  },
  // What a modifier returns: `test.if(…)`, `describe.each(…)`.
  CallExpression: (node, bound) =>
    isNode(node.callee) && node.callee.type === "MemberExpression"
      ? declares(node.callee, bound)
      : undefined,
  // `cond ? test.skip : test`, when both sides declare the same.
  ConditionalExpression: (node, bound) => {
    const yes = declares(node.consequent, bound);
    return yes === declares(node.alternate, bound) ? yes : undefined;
  },
  ParenthesizedExpression: (node, bound) => declares(node.expression, bound),
  TSAsExpression: (node, bound) => declares(node.expression, bound),
};

/**
 * What a callee declares, when it is a declarer: a bound name, or a modifier
 * of one, or the call a modifier such as `.if(…)` or `.each(…)` returns.
 */
function declares(node: unknown, bound: Bound): Kind | undefined {
  if (!isNode(node)) return undefined;
  return THROUGH[node.type]?.(node, bound);
}

/** The names an import from `bun:test` binds to a declarer, each with its kind. */
function importedDeclarers(node: AstNode): Array<[string, Kind]> {
  const source = node.source as AstNode | undefined;
  if (node.type !== "ImportDeclaration" || source?.value !== "bun:test")
    return [];
  return ((node.specifiers ?? []) as AstNode[]).flatMap((specifier) => {
    const imported = identifier(specifier.imported);
    const local = identifier(specifier.local);
    const kind = imported ? DECLARERS[imported] : undefined;
    return kind && local ? [[local, kind] as [string, Kind]] : [];
  });
}

/** Bind each constant whose value declares; whether any new name was bound. */
function bindConstants(constants: AstNode[], bound: Map<string, Kind>) {
  let grew = false;
  for (const constant of constants) {
    const name = identifier(constant.id) as string;
    const kind = declares(constant.init, bound);
    if (kind && !bound.has(name)) {
      bound.set(name, kind);
      grew = true;
    }
  }
  return grew;
}

/**
 * The names a program binds to a declarer: bun's own, an aliased import of
 * one from `bun:test`, and a constant whose value is a declarer or a
 * modifier of one, followed until no new name appears.
 */
function declarers(program: AstNode): Map<string, Kind> {
  const bound = new Map(Object.entries(DECLARERS));
  const constants: AstNode[] = [];
  walk(program, (node) => {
    for (const [name, kind] of importedDeclarers(node)) bound.set(name, kind);
    if (node.type === "VariableDeclarator" && identifier(node.id))
      constants.push(node);
  });
  while (bindConstants(constants, bound));
  return bound;
}

/** A source that does not parse: its titles cannot be read. */
export class UnparsableSource extends Error {}

function parse(source: string, file: string): AstNode {
  const parsed = parseSync(file.endsWith(".tsx") ? file : "source.ts", source, {
    sourceType: "module",
  });
  if (parsed.errors.length)
    throw new UnparsableSource(
      `${file} does not parse: ${parsed.errors.map((e) => e.message).join("; ")}`,
    );
  return parsed.program as unknown as AstNode;
}

/** The titles a source declares, each a `describe`'s or a test's. */
export const declaredTitles = (source: string, file = "source.ts"): Declared =>
  titlesOf(parse(source, file));

function titlesOf(program: AstNode): Declared {
  const into = emptyDeclared();
  const bound = declarers(program);
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const kind = declares(node.callee, bound);
    const parts = kind && literalParts((node.arguments as unknown[])[0]);
    if (kind && parts)
      record(parts, kind === "block" ? into.blocks : into.tests);
  });
  return into;
}

const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts"];

/** The files that can declare tests: a JSON or text import declares none. */
const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** The specifiers a program imports or re-exports from, static and dynamic. */
function specifiers(program: AstNode): string[] {
  const found: string[] = [];
  walk(program, (node) => {
    const from =
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ImportExpression"
        ? literalParts(node.source)
        : undefined;
    if (from?.length === 1 && from[0] !== undefined) found.push(from[0]);
  });
  return found;
}

/** The relative imports of `file` that resolve to a file under `root`. */
function imports(root: string, file: string, program: AstNode): string[] {
  const found: string[] = [];
  for (const specifier of specifiers(program)) {
    if (!/^\.{1,2}\//.test(specifier)) continue;
    const base = resolve(dirname(file), specifier);
    const path = EXTENSIONS.map((ext) => base + ext).find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    );
    const inside = path && !relative(root, path).startsWith("..");
    if (
      path &&
      inside &&
      SCRIPT.test(path) &&
      !path.split(sep).includes("node_modules")
    )
      found.push(path);
  }
  return found;
}

const merge = (from: Literals, into: Literals) => {
  for (const text of from.plain) into.plain.add(text);
  into.patterns.push(...from.patterns);
};

/** Finds test titles in a test file and what it imports; reads each file once. */
export class TitleIndex {
  private readonly perFile = new Map<
    string,
    { declared: Declared; imports: string[] }
  >();
  private readonly perTest = new Map<string, Declared>();
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  private read(path: string) {
    let known = this.perFile.get(path);
    if (!known) {
      const source = readFileSync(path, "utf8");
      const program = parse(source, relative(this.root, path));
      known = {
        declared: titlesOf(program),
        imports: imports(this.root, path, program),
      };
      this.perFile.set(path, known);
    }
    return known;
  }

  /** The titles the test file and every file it reaches by a relative import declare. */
  private closure(file: string): Declared {
    let all = this.perTest.get(file);
    if (all) return all;
    all = emptyDeclared();
    const queue = [resolve(join(this.root, file))];
    const seen = new Set(queue);
    for (let path = queue.shift(); path; path = queue.shift()) {
      const { declared, imports: next } = this.read(path);
      merge(declared.blocks, all.blocks);
      merge(declared.tests, all.tests);
      for (const imported of next)
        if (!seen.has(imported)) {
          seen.add(imported);
          queue.push(imported);
        }
    }
    this.perTest.set(file, all);
    return all;
  }

  /**
   * Whether `name` is declared: each title before the last a block's, the
   * last a test's, or a block's for a hook's failure, `(unnamed)`. A title
   * may itself hold ` > `, so the name's parts are matched as runs of one or
   * more parts each. Throws an UnparsableSource for a file that does not parse.
   */
  has(file: string, name: string): boolean {
    const found = this.closure(file);
    const matches = (titles: Literals, title: string) =>
      titles.plain.has(title) ||
      titles.patterns.some((pattern) => pattern.test(title));
    const parts = name.split(" > ");
    const hook = parts.at(-1) === UNNAMED;
    if (hook) parts.pop();
    if (!parts.length) return hook;
    const run = (start: number, end: number) =>
      parts.slice(start, end).join(" > ");
    // blocks[end]: the first `end` parts are a chain of block titles.
    const blocks = [true];
    for (let end = 1; end <= parts.length; end++)
      blocks[end] = Array.from({ length: end }, (_, start) => start).some(
        (start) => blocks[start] && matches(found.blocks, run(start, end)),
      );
    if (hook) return blocks[parts.length] === true;
    return Array.from({ length: parts.length }, (_, start) => start).some(
      (start) =>
        blocks[start] && matches(found.tests, run(start, parts.length)),
    );
  }
}
