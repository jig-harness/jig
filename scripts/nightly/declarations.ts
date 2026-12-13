// The tests and blocks a source declares, read from its syntax tree: the
// facts titles.ts matches a recorded test's name against. A declaration is a
// call to `describe`, `test` or `it`, to one of their modifiers (`test.skip`,
// `test.if(…)`, `describe.each(…)` and the rest), or to a name bound to one:
// an aliased import from `bun:test`, a constant such as `const localTest =
// cond ? test.skip : test`, or a name taken by destructuring from an object
// whose property holds one (`const { browserIt } = await suite()`, where the
// suite returns `{ browserIt: cond ? it : it.skip }`). Its title is its first
// argument. A string literal matches itself; placeholders (a template
// literal's `${…}`, and under `.each` its `%s`, `%p` and the rest, or `$name`
// for a row's field) match any text in their place. A title computed some
// other way (a loop's variable, a condition, an `.each` title that is all
// placeholders) matches any string literal of its own file or of the JSON
// data it imports, since a table-driven test takes its titles from rows
// written there. Each declaration keeps the titles of the blocks around it: a
// function passed to a declaration is that block's body, and any other
// function floats, since what it declares sits wherever it is called: inside
// the block that holds it, or for one at the top of a file, any block.
import { parseSync } from "oxc-parser";

/** What a test-declaring function declares. */
export type Kind = "block" | "test";

/** A runner as it passes between files: what it declares, and whether it declares through `.each`. */
export interface Runner {
  kind: Kind;
  each: boolean;
}

export type RunnerKeys = ReadonlyMap<string, Runner>;

/** One title: the text it spells, the pattern its placeholders make, or for a computed one the strings it may take. */
export interface Title {
  text: string;
  pattern?: RegExp;
  among?: ReadonlySet<string>;
}

/** Whether a title matches a name's run of parts. */
export const titleMatches = (title: Title, name: string): boolean =>
  title.among
    ? title.among.has(name)
    : title.pattern
      ? title.pattern.test(name)
      : title.text === name;

/** One `describe` or test: its title last in the chain of the blocks around it, outermost first. */
export interface Declaration {
  kind: Kind;
  chain: Title[];
  /** Declared inside a function that is not a block's body: the blocks around it are those of its caller. */
  floating: boolean;
}

/** A parsed source: its tree, and the nodes that bind declarers. */
export interface Parsed {
  program: AstNode;
  /** The names its imports from `bun:test` bind to a declarer. */
  imported: Array<[string, Kind]>;
  /** Its variable declarators, which may bind a declarer. */
  declarators: AstNode[];
  /** Its object properties, which may offer a declarer to another file: `browserIt: cond ? it : it.skip`. */
  properties: AstNode[];
  /** The keys its declarations destructure, which another file's runner properties may supply. */
  destructures: Set<string>;
  /** Every string literal it holds, and those of the JSON data it imports: the titles a computed title may take. */
  strings: Set<string>;
  /** Identifier names present in the parsed file, for skipping fruitless declaration walks. */
  identifiers: Set<string>;
}

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `test.each`'s placeholders: printf-style, `%#` and `$#` the row's index, `$field` a row's value. `%%` is a percent sign, not one. */
const EACH_PLACEHOLDER = /%[spdifjoO#$]|\$#|\$[A-Za-z_][\w.]*/;

/** The fewest characters outside placeholders a literal needs to count as a title. */
const MIN_FIXED_TEXT = 8;

/**
 * The title a literal's parts spell, with `.each`'s placeholders when it
 * declares through `.each`; none when it is mostly placeholders and would
 * match any name.
 */
function titleOf(parts: string[], each: boolean): Title | undefined {
  const placeholder = each ? EACH_PLACEHOLDER : /(?!)/;
  // Each part's text between its `%%`s, split around its placeholders.
  const fixed = parts.map((part) =>
    (each ? part.split("%%") : [part]).map((chunk) => chunk.split(placeholder)),
  );
  const spelled = fixed
    .map((chunks) => chunks.map((pieces) => pieces.join("")).join("%"))
    .join("");
  if (parts.length === 1 && fixed.flat().every((pieces) => pieces.length === 1))
    return { text: spelled };
  if (spelled.trim().length < MIN_FIXED_TEXT) return undefined;
  const pattern = fixed
    .map((chunks) =>
      chunks.map((pieces) => pieces.map(escapeRegex).join("[^]*")).join("%"),
    )
    .join("[^]*");
  return { text: parts.join("…"), pattern: new RegExp(`^${pattern}$`) };
}

/** What the oxc tree holds that the walk reads. */
export interface AstNode {
  type: string;
  [key: string]: unknown;
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

/** Visit each child AST node of `node` in source order without intermediate array allocations. */
function forEachChild(node: AstNode, visit: (child: AstNode) => void): void {
  for (const key in node) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) visit(item);
    } else if (isNode(value)) {
      visit(value);
    }
  }
}

function walk(node: AstNode, visit: (node: AstNode) => void): void {
  visit(node);
  forEachChild(node, (child) => walk(child, visit));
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

/** A property's key as a name: `browserIt` in `{ browserIt: … }` or `{ "browserIt": … }`. */
function keyName(property: AstNode): string | undefined {
  if (property.computed) return undefined;
  return identifier(property.key) ?? literalParts(property.key)?.join("");
}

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
  // A tagged table: test.each`…`.
  TaggedTemplateExpression: (node, bound) =>
    isNode(node.tag) && node.tag.type === "MemberExpression"
      ? declares(node.tag, bound)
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

/** The modifiers that are called for a runner, so their own call declares nothing. */
const FACTORIES = new Set(["each", "if", "skipIf", "todoIf"]);

/** Whether a call only makes a runner: `test.each(rows)`, `it.skipIf(cond)`. */
const makesRunner = (node: AstNode): boolean =>
  isNode(node.callee) &&
  node.callee.type === "MemberExpression" &&
  FACTORIES.has(identifier(node.callee.property) ?? "");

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

/** The local names an object pattern binds, each with the key it takes: `{ browserIt, x: y }`. */
function destructured(pattern: unknown): Array<[string, string]> {
  if (!isNode(pattern) || pattern.type !== "ObjectPattern") return [];
  return ((pattern.properties ?? []) as AstNode[]).flatMap((property) => {
    const key = property.type === "Property" ? keyName(property) : undefined;
    const local = identifier(property.value);
    return key && local ? [[local, key] as [string, string]] : [];
  });
}

/** What one declarator binds to a declarer: its name, or the names it destructures a runner property into. */
function binds(
  declarator: AstNode,
  bound: Bound,
  each: ReadonlySet<string>,
  runnerKeys: RunnerKeys,
): Array<[string, Runner]> {
  const name = identifier(declarator.id);
  if (name) {
    const kind = declares(declarator.init, bound);
    return kind
      ? [[name, { kind, each: throughEach(declarator.init, each) }]]
      : [];
  }
  return destructured(declarator.id).flatMap(([local, key]) => {
    const runner = runnerKeys.get(key);
    return runner ? [[local, runner] as [string, Runner]] : [];
  });
}

/**
 * The names a program binds to a declarer: bun's own, an aliased import of
 * one from `bun:test`, a constant whose value is a declarer or a modifier of
 * one, and a name destructured from a property `runnerKeys` names, followed
 * until no new name appears. `each` holds those bound through `.each`.
 */
function declarers(
  { imported, declarators }: Pick<Parsed, "imported" | "declarators">,
  runnerKeys: RunnerKeys,
): { bound: Map<string, Kind>; each: Set<string> } {
  const bound = new Map([...Object.entries(DECLARERS), ...imported]);
  const each = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const declarator of declarators)
      for (const [name, runner] of binds(declarator, bound, each, runnerKeys))
        if (!bound.has(name)) {
          bound.set(name, runner.kind);
          if (runner.each) each.add(name);
          grew = true;
        }
  }
  return { bound, each };
}

/** A source that does not parse: its declarations cannot be read. */
export class UnparsableSource extends Error {}

/** Parse a source, and read the nodes that bind and offer declarers. */
export function parse(source: string, file = "source.ts"): Parsed {
  const parsed = parseSync(file, source, { sourceType: "module" });
  if (parsed.errors.length)
    throw new UnparsableSource(
      `${file} does not parse: ${parsed.errors.map((e) => e.message).join("; ")}`,
    );
  const program = parsed.program as unknown as AstNode;
  const read = {
    imported: [] as Array<[string, Kind]>,
    declarators: [] as AstNode[],
    properties: [] as AstNode[],
    strings: new Set<string>(),
    identifiers: new Set<string>(),
  };
  walk(program, (node) => {
    if (node.type === "Identifier" && typeof node.name === "string")
      read.identifiers.add(node.name);
    const parts = literalParts(node);
    if (parts?.length === 1) read.strings.add(parts[0] as string);
    read.imported.push(...importedDeclarers(node));
    if (node.type === "VariableDeclarator") read.declarators.push(node);
    if (node.type === "Property") read.properties.push(node);
  });
  const destructures = new Set(
    read.declarators.flatMap((d) => destructured(d.id).map(([, key]) => key)),
  );
  return { program, ...read, destructures };
}

/**
 * The object properties of a parsed source whose value is a declarer, by key:
 * what it offers a file that destructures one. `runnerKeys` names those the
 * source may itself have taken, so one forwarded under another key is offered.
 */
export function offeredRunners(
  parsed: Parsed,
  runnerKeys: RunnerKeys = new Map(),
): Map<string, Runner> {
  const { bound, each } = declarers(parsed, runnerKeys);
  const offered = new Map<string, Runner>();
  for (const property of parsed.properties) {
    const key = keyName(property);
    const kind = key && declares(property.value, bound);
    if (key && kind)
      offered.set(key, {
        kind,
        each: throughEach(property.value, each) || !!offered.get(key)?.each,
      });
  }
  return offered;
}

const FUNCTIONS = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

/** Where a declaration sits: the blocks around it. */
type Scope = Omit<Declaration, "kind">;

/** The children through which a callee's runner may come, by node type. */
const SOURCES: Record<string, string[]> = {
  CallExpression: ["callee"],
  TaggedTemplateExpression: ["tag"],
  MemberExpression: ["object"],
  ParenthesizedExpression: ["expression"],
  TSAsExpression: ["expression"],
  ConditionalExpression: ["consequent", "alternate"],
};

/** Whether a declarer callee goes through `.each`, whose rows fill its title's placeholders; `names` are bound through it. */
function throughEach(node: unknown, names: ReadonlySet<string>): boolean {
  if (!isNode(node)) return false;
  if (node.type === "Identifier") return names.has(String(node.name));
  if (node.type === "MemberExpression" && identifier(node.property) === "each")
    return true;
  return (SOURCES[node.type] ?? []).some((key) =>
    throughEach(node[key], names),
  );
}

class Collector {
  readonly found: Declaration[] = [];
  private readonly bound: Bound;
  private readonly each: ReadonlySet<string>;
  private readonly strings: ReadonlySet<string>;
  constructor(
    { bound, each }: ReturnType<typeof declarers>,
    strings: ReadonlySet<string>,
  ) {
    this.bound = bound;
    this.each = each;
    this.strings = strings;
  }

  /** Collect what `node` declares, in `scope`; a function that is no block's body floats. */
  visit(node: AstNode, scope: Scope): void {
    const within = FUNCTIONS.has(node.type)
      ? { chain: scope.chain, floating: true }
      : scope;
    const kind =
      node.type === "CallExpression" && !makesRunner(node)
        ? declares(node.callee, this.bound)
        : undefined;
    if (kind) this.declaration(node, kind, within);
    else forEachChild(node, (child) => this.visit(child, within));
  }

  /** The arguments in a declarer's callee (`.each`'s rows, `.if`'s condition): a modifier's own call declares nothing. */
  private callee(node: unknown, scope: Scope): void {
    if (!isNode(node)) return;
    if (node.type === "CallExpression") {
      for (const argument of (node.arguments as unknown[]).filter(isNode))
        this.visit(argument, scope);
      this.callee(node.callee, scope);
    } else if (node.type === "TaggedTemplateExpression") {
      if (isNode(node.quasi)) this.visit(node.quasi, scope);
      this.callee(node.tag, scope);
    } else if (node.type === "MemberExpression")
      this.callee(node.object, scope);
  }

  /** A declaration's title: its literal's, or a computed one's, which takes any of the file's strings. */
  private title(node: AstNode): Title {
    const parts = literalParts((node.arguments as unknown[])[0]);
    return (
      (parts && titleOf(parts, throughEach(node.callee, this.each))) ?? {
        text: "(computed)",
        among: this.strings,
      }
    );
  }

  /** One declaration, and what its body declares inside it. */
  private declaration(node: AstNode, kind: Kind, scope: Scope): void {
    const [first, ...rest] = node.arguments as unknown[];
    const inner: Scope = {
      chain: [...scope.chain, this.title(node)],
      floating: scope.floating,
    };
    this.found.push({ kind, ...inner });
    this.callee(node.callee, scope);
    for (const argument of [first, ...rest].filter(isNode))
      if (argument !== first && FUNCTIONS.has(argument.type))
        forEachChild(argument, (child) => this.visit(child, inner));
      else this.visit(argument, scope);
  }
}

function referencesAny(
  identifiers: ReadonlySet<string>,
  bound: ReadonlyMap<string, Kind>,
): boolean {
  for (const name of bound.keys()) if (identifiers.has(name)) return true;
  return false;
}

/**
 * The declarations of a parsed source, outermost first; `runnerKeys` names
 * the declarer properties of the files it imports, so a runner destructured
 * from one declares.
 */
export function declarations(
  parsed: Parsed,
  runnerKeys: RunnerKeys = new Map(),
): Declaration[] {
  const resolved = declarers(parsed, runnerKeys);
  if (!referencesAny(parsed.identifiers, resolved.bound)) return [];
  const collector = new Collector(resolved, parsed.strings);
  collector.visit(parsed.program, { chain: [], floating: false });
  return collector.found;
}
