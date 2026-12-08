// The tests and blocks a source declares, read from its syntax tree: the
// facts titles.ts matches a recorded test's name against. A declaration is a
// call to `describe`, `test` or `it`, to one of their modifiers (`test.skip`,
// `test.if(…)`, `describe.each(…)` and the rest), or to a name bound to one:
// an aliased import from `bun:test`, a constant such as `const localTest =
// cond ? test.skip : test`, or a name taken by destructuring from an object
// whose property holds one (`const { browserIt } = await suite()`, where the
// suite returns `{ browserIt: cond ? it : it.skip }`). Its title is its first
// argument, a string or template literal; a title written with placeholders
// (a template literal's `${…}`, `test.each`'s `%s`, `%p` and the rest, or
// `$name` for a row's field) matches any text in their place. Each
// declaration keeps the titles of the blocks around it: a function passed to
// a declaration is that block's body, and any other function is floating,
// since what it declares sits in whatever block calls it.
import { parseSync } from "oxc-parser";

/** What a test-declaring function declares. */
export type Kind = "block" | "test";

/** One title: the text it spells and, when it has placeholders, the pattern it matches. */
export interface Title {
  text: string;
  pattern?: RegExp;
}

/** Whether a title matches a name's run of parts. */
export const titleMatches = (title: Title, name: string): boolean =>
  title.pattern ? title.pattern.test(name) : title.text === name;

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
  /** Object properties whose value is a declarer, by key: `browserIt: cond ? it : it.skip`. */
  runnerKeys: Map<string, Kind>;
  /** The keys its declarations destructure, which another file's runner properties may supply. */
  destructures: Set<string>;
}

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `test.each`'s placeholders: printf-style, `%#` the row's index, `$field` a row's value. */
const EACH_PLACEHOLDER = /%[spdifjo#]|\$[A-Za-z_][\w.]*/;

/** The fewest characters outside placeholders a literal needs to count as a title. */
const MIN_FIXED_TEXT = 8;

/** The title a literal's parts spell, or none when it is mostly placeholders and would match any name. */
function titleOf(parts: string[]): Title | undefined {
  const whole = parts.join("");
  if (parts.length === 1 && !EACH_PLACEHOLDER.test(whole))
    return { text: whole };
  const fixed = parts.map((part) => part.split(EACH_PLACEHOLDER));
  if (fixed.flat().join("").trim().length < MIN_FIXED_TEXT) return undefined;
  const pattern = fixed
    .map((pieces) => pieces.map(escapeRegex).join("[^]*"))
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
  runnerKeys: Bound,
): Array<[string, Kind]> {
  const name = identifier(declarator.id);
  if (name) {
    const kind = declares(declarator.init, bound);
    return kind ? [[name, kind]] : [];
  }
  return destructured(declarator.id).flatMap(([local, key]) => {
    const kind = runnerKeys.get(key);
    return kind ? [[local, kind] as [string, Kind]] : [];
  });
}

/**
 * The names a program binds to a declarer: bun's own, an aliased import of
 * one from `bun:test`, a constant whose value is a declarer or a modifier of
 * one, and a name destructured from a property `runnerKeys` names, followed
 * until no new name appears.
 */
function declarers(
  { imported, declarators }: Pick<Parsed, "imported" | "declarators">,
  runnerKeys: Bound,
): Map<string, Kind> {
  const bound = new Map([...Object.entries(DECLARERS), ...imported]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const declarator of declarators)
      for (const [name, kind] of binds(declarator, bound, runnerKeys))
        if (!bound.has(name)) {
          bound.set(name, kind);
          grew = true;
        }
  }
  return bound;
}

/** A source that does not parse: its declarations cannot be read. */
export class UnparsableSource extends Error {}

/** Parse a source, and read the declarer properties it offers to the files that import it. */
export function parse(source: string, file = "source.ts"): Parsed {
  const parsed = parseSync(file.endsWith(".tsx") ? file : "source.ts", source, {
    sourceType: "module",
  });
  if (parsed.errors.length)
    throw new UnparsableSource(
      `${file} does not parse: ${parsed.errors.map((e) => e.message).join("; ")}`,
    );
  const program = parsed.program as unknown as AstNode;
  const read = {
    imported: [] as Array<[string, Kind]>,
    declarators: [] as AstNode[],
    properties: [] as AstNode[],
  };
  walk(program, (node) => {
    read.imported.push(...importedDeclarers(node));
    if (node.type === "VariableDeclarator") read.declarators.push(node);
    if (node.type === "Property") read.properties.push(node);
  });
  const bound = declarers(read, new Map());
  const runnerKeys = new Map<string, Kind>();
  for (const property of read.properties) {
    const key = keyName(property);
    const kind = key && declares(property.value, bound);
    if (key && kind) runnerKeys.set(key, kind);
  }
  const destructures = new Set(
    read.declarators.flatMap((d) => destructured(d.id).map(([, key]) => key)),
  );
  return { program, ...read, runnerKeys, destructures };
}

const FUNCTIONS = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

/** Where a declaration sits: the blocks around it, or none when one of them has a title no literal spells. */
type Scope = Omit<Declaration, "kind"> | undefined;

class Collector {
  readonly found: Declaration[] = [];
  private readonly bound: Bound;
  constructor(bound: Bound) {
    this.bound = bound;
  }

  /** Collect what `node` declares, in `scope`; a function that is no block's body floats. */
  visit(node: AstNode, scope: Scope): void {
    const within = FUNCTIONS.has(node.type)
      ? { chain: [], floating: true }
      : scope;
    const kind =
      node.type === "CallExpression"
        ? declares(node.callee, this.bound)
        : undefined;
    if (kind) this.declaration(node, kind, within);
    else for (const child of childrenOf(node)) this.visit(child, within);
  }

  /** One declaration, and what its body declares inside it. */
  private declaration(node: AstNode, kind: Kind, scope: Scope): void {
    const [first, ...rest] = node.arguments as unknown[];
    const parts = literalParts(first);
    const title = parts && titleOf(parts);
    const inner: Scope =
      title && scope
        ? { chain: [...scope.chain, title], floating: scope.floating }
        : undefined;
    if (inner) this.found.push({ kind, ...inner });
    this.visit(node.callee as AstNode, scope);
    for (const argument of [first, ...rest].filter(isNode))
      if (argument !== first && FUNCTIONS.has(argument.type))
        for (const child of childrenOf(argument)) this.visit(child, inner);
      else this.visit(argument, scope);
  }
}

/**
 * The declarations of a parsed source, outermost first; `runnerKeys` names
 * the declarer properties of the files it imports, so a runner destructured
 * from one declares.
 */
export function declarations(
  parsed: Parsed,
  runnerKeys: Bound = new Map(),
): Declaration[] {
  const collector = new Collector(declarers(parsed, runnerKeys));
  collector.visit(parsed.program, { chain: [], floating: false });
  return collector.found;
}
