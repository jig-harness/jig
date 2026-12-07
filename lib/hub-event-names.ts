// Scope: the syntax-level half of the hub telemetry inventory
// (scripts/check-hub-telemetry.ts) — resolving an event literal's final
// name, and the AST shapes that resolution needs. Kept out of the gate
// script so each file stays reviewable; nothing here knows what an
// emission is.
import { type AstNode, isNode } from "../scripts/check-throws.ts";

/** Every node in a parsed tree, depth-first, with its ancestors (root
 * first, the node itself excluded). */
export function* treeNodes(
  node: unknown,
  ancestors: readonly AstNode[] = [],
): Generator<{ node: AstNode; ancestors: readonly AstNode[] }> {
  if (Array.isArray(node)) {
    for (const child of node) yield* treeNodes(child, ancestors);
    return;
  }
  if (!isNode(node)) return;
  yield { node, ancestors };
  const below = [...ancestors, node];
  for (const [key, value] of Object.entries(node))
    if (key !== "parent" && key !== "type") yield* treeNodes(value, below);
}

/** The statically written text a key expression names, or null when the
 * key is not statically written. */
function staticKeyText(key: AstNode): string | null {
  if (key.type === "Identifier") return String(key.name);
  return computedKeyText(key);
}

/** A property's key: its text when statically written, `unknown` when a
 * computed key may be any string — `name` included — and null when the
 * node is not a property (a spread). */
type KeyResolution =
  | { readonly kind: "static"; readonly text: string }
  | { readonly kind: "unknown" };

function propertyKeyOf(property: AstNode): KeyResolution | null {
  if (property.type !== "Property") return null;
  const key = isNode(property.key) ? property.key : null;
  const text =
    key === null
      ? null
      : property.computed
        ? computedKeyText(key)
        : staticKeyText(key);
  return text === null ? { kind: "unknown" } : { kind: "static", text };
}

/** The statically written text a computed key names, null when the key's
 * value cannot be read. */
function computedKeyText(key: AstNode): string | null {
  if (key.type === "Literal")
    return typeof key.value === "string" ? key.value : null;
  if (key.type === "TemplateLiteral" && templateExpressions(key).length === 0)
    return cookedOf((key.quasis as AstNode[])[0]);
  return null;
}

/** The string key a statically written property names, null when it names
 * none. */
export function propertyKey(property: AstNode): string | null {
  const key = propertyKeyOf(property);
  return key !== null && key.kind === "static" ? key.text : null;
}

/**
 * The statically written member a member expression reads: an identifier's
 * text for a non-computed member, a string literal or an expression-free
 * template for a computed one, and null when the member is computed from a
 * value the parser cannot read. `.event` and `["event"]` are the same
 * member; `[name]` is none this check can name.
 */
export function memberKey(member: AstNode): string | null {
  if (member.type !== "MemberExpression") return null;
  const key = isNode(member.property) ? member.property : null;
  if (key === null) return null;
  if (!member.computed)
    return key.type === "Identifier" ? String(key.name) : null;
  return computedKeyText(key);
}

/**
 * The static text a `name:` value carries: a string literal of either
 * quote style, or a template literal. An expression of any other shape —
 * an identifier, a member access, a call — reads as null: no static
 * inventory can see what it names.
 */
function staticName(
  value: AstNode,
  source: string,
): { kind: "literal" | "template"; text: string } | null {
  if (value.type === "Literal" && typeof value.value === "string")
    return { kind: "literal", text: value.value };
  if (value.type !== "TemplateLiteral") return null;
  const expressions = value.expressions as AstNode[];
  if (expressions.length === 0)
    return {
      kind: "literal",
      text: cookedOf((value.quasis as AstNode[])[0]),
    };
  return { kind: "template", text: templateText(value, source) };
}

/** A template element's cooked text. */
function cookedOf(quasi: AstNode | undefined): string {
  return String((quasi?.value as { cooked?: string })?.cooked ?? "");
}

/** A template literal's source text, its expressions held in `${…}`. */
function templateText(value: AstNode, source: string): string {
  const quasis = value.quasis as AstNode[];
  const expressions = value.expressions as AstNode[];
  let text = "";
  for (let at = 0; at < expressions.length; at++) {
    const expression = expressions[at];
    if (expression === undefined) break;
    text += cookedOf(quasis[at]);
    text += `\${${source.slice(expression.start, expression.end)}}`;
  }
  return text + cookedOf(quasis[expressions.length]);
}

/** The interpolated expressions of a template value. */
export function templateExpressions(value: AstNode): readonly AstNode[] {
  return ((value.expressions as AstNode[] | undefined) ?? []).filter(isNode);
}

/** The properties an object literal names, whatever their kind. */
function propertiesOf(object: AstNode): readonly AstNode[] {
  return ((object.properties as AstNode[] | undefined) ?? []).filter(isNode);
}

/** The statically written string keys an object literal names, in source
 * order. */
export function staticKeys(object: AstNode): readonly string[] {
  const keys: string[] = [];
  for (const property of propertiesOf(object)) {
    const key = propertyKeyOf(property);
    if (key !== null && key.kind === "static") keys.push(key.text);
  }
  return keys;
}

/**
 * An object literal the event's own mandatory keys shape — `name`, `at`,
 * `fields` — is a construction of a hub event: its name the inventory must
 * read or refuse. A computed key the parser cannot read may name `name`,
 * so a literal carrying `at` and `fields` and such a key is a construction
 * too. A literal carrying a `kind` key is a telemetry record (the export
 * type's own discriminator; an event has no `kind`), built downstream of
 * the port from an event the inventory already read.
 */
export function isEventConstruction(object: AstNode): boolean {
  const keys = new Set(staticKeys(object));
  if (keys.has("kind")) return false;
  const mayName =
    keys.has("name") ||
    propertiesOf(object).some((property) => {
      const key = propertyKeyOf(property);
      return key !== null && key.kind === "unknown";
    });
  return mayName && keys.has("at") && keys.has("fields");
}

/** The expression inside any parentheses written around it. */
export function unwrap(expression: AstNode): AstNode {
  let current = expression;
  while (
    current.type === "ParenthesizedExpression" &&
    isNode(current.expression)
  )
    current = current.expression;
  return current;
}

/** The name a resolution carries, or null when it does not settle on one. */
export type NameResolution =
  | {
      readonly kind: "literal" | "template";
      readonly text: string;
      readonly value: AstNode;
    }
  | { readonly kind: "unreadable" }
  | { readonly kind: "none" };

function sameName(one: NameResolution, other: NameResolution): boolean {
  return (
    one.kind !== "unreadable" &&
    one.kind !== "none" &&
    one.kind === other.kind &&
    one.text === (other as { text?: string }).text
  );
}

/**
 * Whether a spread's argument can set `name`, and the name it sets when
 * the inventory can read it: an object literal names itself, a conditional
 * names what both its branches agree on, and anything else an
 * identifier, a call, a member access — reads as unreadable.
 */
function spreadName(argument: AstNode, source: string): NameResolution | null {
  const expression = unwrap(argument);
  if (expression.type === "ObjectExpression")
    return literalSpreadName(expression, source);
  if (expression.type === "ConditionalExpression")
    return conditionalSpreadName(expression, source);
  return { kind: "unreadable" };
}

/** The name a spread of an object literal sets, null when it sets none. */
function literalSpreadName(
  literal: AstNode,
  source: string,
): NameResolution | null {
  const resolution = finalName(literal, source);
  return resolution.kind === "none" ? null : resolution;
}

/**
 * The name a spread of a conditional sets: what both its branches agree
 * on, null when neither can set `name`, `unreadable` when they disagree
 * or either cannot be read.
 */
function conditionalSpreadName(
  expression: AstNode,
  source: string,
): NameResolution | null {
  const whenTrue = isNode(expression.consequent)
    ? spreadName(expression.consequent, source)
    : null;
  const whenFalse = isNode(expression.alternate)
    ? spreadName(expression.alternate, source)
    : null;
  if (whenTrue === null && whenFalse === null) return null;
  if (whenTrue !== null && whenFalse !== null && sameName(whenTrue, whenFalse))
    return whenTrue;
  return { kind: "unreadable" };
}

/**
 * The final `name` an object literal carries. Properties resolve in
 * source order — the last `name` property wins — and a spread that may
 * define `name` overwrites whatever came before it: with what it names
 * when the inventory can read that, `unreadable` when it cannot.
 */
export function finalName(object: AstNode, source: string): NameResolution {
  let current: NameResolution = { kind: "none" };
  for (const property of propertiesOf(object)) {
    const spread = spreadResolution(property, source);
    if (spread !== null) {
      current = spread;
      continue;
    }
    const key = propertyKeyOf(property);
    if (key === null) continue;
    if (key.kind === "unknown") {
      current = { kind: "unreadable" };
      continue;
    }
    if (key.text !== "name") continue;
    const set = nameResolution(property, source);
    if (set !== null) current = set;
  }
  return current;
}

/** The name a spread property sets, null when it cannot set `name`. */
function spreadResolution(
  property: AstNode,
  source: string,
): NameResolution | null {
  if (property.type !== "SpreadElement") return null;
  const argument = isNode(property.argument) ? property.argument : null;
  return argument === null ? null : spreadName(argument, source);
}

/** The name a `name:` property sets, null when the property's value is not
 * a node. */
function nameResolution(
  property: AstNode,
  source: string,
): NameResolution | null {
  if (property.type !== "Property" || !isNode(property.value)) return null;
  const read = staticName(unwrap(property.value), source);
  return read === null
    ? { kind: "unreadable" }
    : { kind: read.kind, text: read.text, value: property.value };
}

/** The source text of a binding's type annotation, null when it has none. */
export function annotationOf(binding: AstNode, source: string): string | null {
  const annotation = binding.typeAnnotation as AstNode | null | undefined;
  if (!isNode(annotation)) return null;
  return source.slice(annotation.start, annotation.end);
}

/** The enclosing functions of a node, nearest first. */
function enclosingFunctions(ancestors: readonly AstNode[]): readonly AstNode[] {
  const found: AstNode[] = [];
  for (let at = ancestors.length - 1; at >= 0; at--) {
    const node = ancestors[at];
    if (node === undefined) continue;
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    )
      found.push(node);
  }
  return found;
}

/** A name one of the file's own constructs binds, and what binds it. */
export interface FileBinding {
  readonly name: string;
  /** The node that carries the binding: a parameter, a variable declarator, a
   * function or class declaration, an import specifier, or — for a name a
   * destructuring pattern binds — the pattern's own identifier. */
  readonly node: AstNode;
  /** The node's ancestors, root first. */
  readonly ancestors: readonly AstNode[];
}

/** The identifier nodes a binding pattern names, however deeply nested. */
function* patternNames(pattern: unknown): Generator<AstNode> {
  if (!isNode(pattern)) return;
  switch (pattern.type) {
    case "Identifier":
      yield pattern;
      return;
    case "ObjectPattern":
      yield* objectPatternNames(pattern);
      return;
    case "ArrayPattern":
      yield* arrayPatternNames(pattern);
      return;
    case "AssignmentPattern":
      yield* patternNames(pattern.left);
      return;
    case "RestElement":
      yield* patternNames(pattern.argument);
      return;
    case "TSParameterProperty":
      yield* patternNames(pattern.parameter);
      return;
    default:
      return;
  }
}

/** The names an object pattern's entries bind. */
function* objectPatternNames(pattern: AstNode): Generator<AstNode> {
  for (const property of (pattern.properties as unknown[] | undefined) ?? []) {
    if (!isNode(property)) continue;
    yield* patternNames(
      property.type === "Property" ? property.value : property.argument,
    );
  }
}

/** The names an array pattern's elements bind. */
function* arrayPatternNames(pattern: AstNode): Generator<AstNode> {
  for (const element of (pattern.elements as unknown[] | undefined) ?? [])
    yield* patternNames(element);
}

/** The functions whose parameters bind names. */
const FUNCTION_BODIES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const DECLARATIONS = new Set(["FunctionDeclaration", "ClassDeclaration"]);
const IMPORT_SPECIFIERS = new Set([
  "ImportSpecifier",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
]);

/** Declarations that bind their name in the scope around them. */
const NAMED_DECLARATIONS = new Set([
  ...DECLARATIONS,
  "TSEnumDeclaration",
  "TSModuleDeclaration",
  "TSImportEqualsDeclaration",
]);
/** Expressions whose own name binds inside them alone. */
const NAMED_EXPRESSIONS = new Set(["FunctionExpression", "ClassExpression"]);

/** The name a node declares for itself, and the ancestors it binds under. */
function* ownNames(
  node: AstNode,
  ancestors: readonly AstNode[],
): Generator<FileBinding> {
  if (!isNode(node.id) || node.id.type !== "Identifier") return;
  const name = String(node.id.name);
  if (NAMED_DECLARATIONS.has(node.type)) yield { name, node, ancestors };
  if (NAMED_EXPRESSIONS.has(node.type))
    yield { name, node, ancestors: [...ancestors, node] };
}

/** The names a function's parameters or a catch clause's parameter bind. */
function* parameterNames(
  node: AstNode,
  ancestors: readonly AstNode[],
): Generator<FileBinding> {
  const parameters = FUNCTION_BODIES.has(node.type)
    ? ((node.params as unknown[] | undefined) ?? [])
    : node.type === "CatchClause"
      ? [node.param]
      : [];
  for (const parameter of parameters)
    for (const name of patternNames(parameter))
      yield {
        name: String(name.name),
        node: name,
        ancestors: [...ancestors, node],
      };
}

/** The names a variable declarator binds. A `var` binds into the enclosing
 * function or module, whatever blocks it is written in. */
function* declaratorNames(
  node: AstNode,
  ancestors: readonly AstNode[],
): Generator<FileBinding> {
  if (node.type !== "VariableDeclarator" || !isNode(node.id)) return;
  const scoped =
    ancestors.at(-1)?.kind === "var"
      ? ancestors.filter(
          (scope) =>
            scope.type === "Program" || FUNCTION_BODIES.has(scope.type),
        )
      : ancestors;
  if (node.id.type === "Identifier") {
    yield { name: String(node.id.name), node, ancestors: scoped };
    return;
  }
  for (const name of patternNames(node.id))
    yield { name: String(name.name), node: name, ancestors: scoped };
}

/**
 * Every name the file's own syntax binds, with what binds it: a parameter, a
 * catch clause, a variable declarator (a destructuring pattern's entries
 * included), a declaration or a named expression, or an import. A name used
 * without any of these being declared is bound nowhere in the file.
 */
function fileBindings(program: unknown): readonly FileBinding[] {
  const found: FileBinding[] = [];
  for (const { node, ancestors } of treeNodes(program)) {
    found.push(
      ...parameterNames(node, ancestors),
      ...ownNames(node, ancestors),
      ...declaratorNames(node, ancestors),
    );
    if (IMPORT_SPECIFIERS.has(node.type) && isNode(node.local))
      found.push({ name: String(node.local.name), node, ancestors });
  }
  return found;
}

/** The node kinds that open a scope a name binds into. */
const SCOPES = new Set([
  "Program",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
  "BlockStatement",
  "StaticBlock",
  "CatchClause",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
]);

/**
 * Whether the site whose ancestors are `siteAncestors` can see this binding:
 * every scope the declaration sits in must also enclose the site, so a
 * declaration in a sibling or inner block, or in an unrelated function, is
 * not the one the site resolves to. Hoisting is unaffected — a declaration
 * later in the same scope still carries that same scope chain.
 */
function declaresInto(
  binding: FileBinding,
  siteAncestors: readonly AstNode[],
): boolean {
  let at = 0;
  for (const scope of binding.ancestors) {
    if (!SCOPES.has(scope.type)) continue;
    while (at < siteAncestors.length && siteAncestors[at] !== scope) at++;
    if (at === siteAncestors.length) return false;
    at++;
  }
  return true;
}

/**
 * Every binding of `name` the site can see, per `declaresInto`. More than one
 * means the name is shadowed somewhere the site sees, so no caller may read
 * the name as any one of them.
 */
export function visibleBindings(
  name: string,
  siteAncestors: readonly AstNode[],
  program: unknown,
): readonly FileBinding[] {
  return fileBindings(program).filter(
    (binding) => binding.name === name && declaresInto(binding, siteAncestors),
  );
}

/**
 * The nearest enclosing function's parameter of this name — the binding a
 * template's expression or an emission's value resolves to — with the
 * function that declares it and the parameter's type annotation's source
 * text, or null when no enclosing function takes that parameter.
 */
export function nearestParameter(
  name: string,
  ancestors: readonly AstNode[],
  source: string,
): {
  readonly fn: AstNode;
  readonly fnAncestors: readonly AstNode[];
  readonly index: number;
  readonly annotation: string | null;
} | null {
  for (const fn of enclosingFunctions(ancestors)) {
    const declared = ((fn.params as AstNode[] | undefined) ?? []).map(
      (parameter, index) => ({ parameter, index }),
    );
    for (const { parameter, index } of declared)
      if (isNode(parameter) && parameter.type === "Identifier")
        if (String(parameter.name) === name)
          return {
            fn,
            fnAncestors: ancestors.slice(0, ancestors.indexOf(fn)),
            index,
            annotation: annotationOf(parameter, source),
          };
  }
  return null;
}
