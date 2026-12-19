/**
 * The isolation gate's syntax scan: the runtime module loads a source file
 * performs, and the lexical bindings that decide them.
 *
 * A `require` or `mock.module` call is a module load unless an enclosing scope
 * binds `require`, or binds `mock` to a value known not to be Bun's test `mock`
 * imported from `bun:test` (imported under any alias, through a `bun:test`
 * namespace member, or copied through a binding); a parameter or any binding
 * whose value cannot be told may hold the loader, and a computed member of a
 * known mock whose key is not a constant string fails closed. A parameter
 * initializer sees the parameters, not the function body's hoisted `var`s,
 * and a `switch` discriminant is evaluated outside its cases' scope. Every
 * file whose transpiled source names `require` or `mock`, or calls `import(`,
 * is parsed and visited, so every member spelling (`mock.module`,
 * `mock["module"]`, `mock["\x6dodule"]`, ``mock[`module`]``) is read as a
 * module load; a file naming none of them can carry only static imports and
 * re-exports.
 */
import { posix } from "node:path";
import { parseSync } from "oxc-parser";
import { type AstNode, isNode } from "../../../scripts/check-throws.ts";
import { UnreadableSource } from "../../../scripts/import-graph.ts";

/** The text of a string literal or a template literal with no substitution. */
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

const TS_VALUE_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TSExportAssignment",
]);

const TS_RUNTIME_CONTAINERS = new Set([
  "TSEnumDeclaration",
  "TSEnumBody",
  "TSEnumMember",
  "TSModuleDeclaration",
  "TSModuleBlock",
  "TSParameterProperty",
]);

const TS_RUNTIME_KEYS = new Set([
  "body",
  "members",
  "initializer",
  "parameter",
]);

function childrenOf(node: AstNode): Array<[string, AstNode]> {
  return Object.entries(node)
    .filter(([key]) => key !== "parent")
    .flatMap(([key, value]) =>
      (Array.isArray(value) ? value : [value])
        .filter(isNode)
        .map((child): [string, AstNode] => [key, child]),
    );
}

/** The children whose code runs: none of a type, a declaration's `declare` form or a wrapper's type. */
function runtimeChildren(node: AstNode): Array<[string, AstNode]> {
  if (node.type.startsWith("TS")) {
    if (TS_RUNTIME_CONTAINERS.has(node.type))
      return node.declare === true
        ? []
        : childrenOf(node).filter(([key]) => TS_RUNTIME_KEYS.has(key));
    if (!TS_VALUE_WRAPPERS.has(node.type)) return [];
    return isNode(node.expression) ? [["expression", node.expression]] : [];
  }
  if (node.declare === true) return [];
  return childrenOf(node);
}

/** The binding patterns an object or array pattern holds. */
function bindingChildren(pattern: AstNode): unknown[] {
  if (pattern.type === "ObjectPattern")
    return ((pattern.properties as AstNode[]) ?? []).map((property) =>
      property.type === "RestElement" ? property.argument : property.value,
    );
  if (pattern.type === "ArrayPattern")
    return (pattern.elements as unknown[]) ?? [];
  return [];
}

/** What a lexical binding holds, where module-load recognition depends on it. */
type Binding = "other" | "unknown" | "bun-mock" | "bun-test-namespace";

/** A lexical scope: what each name it binds holds, its `const` strings, and the scope that encloses it. */
interface Scope {
  readonly names: ReadonlyMap<string, Binding>;
  readonly constants: ReadonlyMap<string, string>;
  readonly parent: Scope | undefined;
}

interface MutableScope {
  readonly names: Map<string, Binding>;
  readonly constants: Map<string, string>;
  readonly parent: Scope | undefined;
}

function openScope(parent: Scope | undefined): MutableScope {
  return { names: new Map(), constants: new Map(), parent };
}

function patternNames(
  pattern: unknown,
  scope: MutableScope,
  binding: Binding = "other",
): void {
  if (!isNode(pattern)) return;
  if (pattern.type === "Identifier") {
    scope.names.set(String(pattern.name), binding);
    return;
  }
  if (pattern.type === "TSParameterProperty") {
    patternNames(pattern.parameter, scope, binding);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    patternNames(pattern.left, scope, binding);
    return;
  }
  if (pattern.type === "RestElement") {
    patternNames(pattern.argument, scope, binding);
    return;
  }
  for (const child of bindingChildren(pattern))
    patternNames(child, scope, binding);
}

/** The binding of `name` in `scope` or the nearest scope that encloses it. */
function bindingOf(
  scope: Scope | undefined,
  name: string,
): Binding | undefined {
  for (let current = scope; current !== undefined; current = current.parent) {
    const binding = current.names.get(name);
    if (binding !== undefined) return binding;
  }
  return undefined;
}

/** The constant string `name` holds in `scope`, when no nearer binding shadows it. */
function constantOf(
  scope: Scope | undefined,
  name: string,
): string | undefined {
  for (let current = scope; current !== undefined; current = current.parent) {
    if (current.constants.has(name)) return current.constants.get(name);
    if (current.names.has(name)) return undefined;
  }
  return undefined;
}

/** The constant string an expression evaluates to, when it is one. */
function constantString(
  node: unknown,
  scope: Scope | undefined,
): string | undefined {
  if (!isNode(node)) return undefined;
  if (TS_VALUE_WRAPPERS.has(node.type))
    return constantString(node.expression, scope);
  const literal = literalText(node);
  if (literal !== null) return literal;
  if (node.type === "Identifier") return constantOf(scope, String(node.name));
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = constantString(node.left, scope);
    const right = constantString(node.right, scope);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

/** The member name a member expression reads: its spelling or a computed constant string. */
function memberName(node: AstNode, scope: Scope | undefined): string | null {
  if (node.computed === true)
    return constantString(node.property, scope) ?? null;
  return isNode(node.property) && node.property.type === "Identifier"
    ? String(node.property.name)
    : null;
}

/** Whether an expression is the `bun:test` namespace: yes, maybe or no. */
function namespaceOf(
  node: unknown,
  scope: Scope | undefined,
): "no" | "maybe" | "yes" {
  if (!isNode(node)) return "no";
  if (TS_VALUE_WRAPPERS.has(node.type))
    return namespaceOf(node.expression, scope);
  if (node.type !== "Identifier") return "no";
  const binding = bindingOf(scope, String(node.name));
  if (binding === "bun-test-namespace") return "yes";
  return binding === "unknown" ? "maybe" : "no";
}

type MockKind = "no" | "maybe" | "yes";

/** The mock provenance an identifier binding carries. */
function identifierMock(node: AstNode, scope: Scope | undefined): MockKind {
  const binding = bindingOf(scope, String(node.name));
  if (binding === undefined) return node.name === "mock" ? "yes" : "no";
  if (binding === "bun-mock" || binding === "bun-test-namespace") return "yes";
  return binding === "unknown" ? "maybe" : "no";
}

/** The mock provenance a `bun:test` namespace member carries. */
function memberMock(node: AstNode, scope: Scope | undefined): MockKind {
  const namespace = namespaceOf(node.object, scope);
  if (namespace === "no") return "no";
  const property = memberName(node, scope);
  if (property === "mock") return "yes";
  return property === null && namespace === "yes" ? "maybe" : "no";
}

/** Whether a node names Bun's test `mock`: its import, alias, namespace member or the global. */
function mockOf(node: unknown, scope: Scope | undefined): MockKind {
  if (!isNode(node)) return "no";
  if (node.type === "Identifier") return identifierMock(node, scope);
  if (node.type !== "MemberExpression") return "no";
  return memberMock(node, scope);
}

/** The binding a value may carry: equal outcomes stay, a possible loader is unknown. */
function mergedBindings(a: Binding, b: Binding): Binding {
  if (a === b) return a;
  return a === "other" && b === "other" ? "other" : "unknown";
}

/** The binding an identifier's value carries. */
function identifierValue(node: AstNode, scope: Scope | undefined): Binding {
  const binding = bindingOf(scope, String(node.name));
  if (binding !== undefined) return binding;
  return node.name === "mock" ? "bun-mock" : "other";
}

/** The binding a `bun:test` namespace member's value carries. */
function memberValue(node: AstNode, scope: Scope | undefined): Binding {
  if (namespaceOf(node.object, scope) !== "yes") return "unknown";
  const property = memberName(node, scope);
  if (property === "mock") return "bun-mock";
  return property === null ? "unknown" : "other";
}

/** The binding a wrapping or compound expression carries, when it can be told. */
function compoundValue(node: AstNode, scope: Scope | undefined): Binding {
  switch (node.type) {
    case "ConditionalExpression":
      return mergedBindings(
        valueBinding(node.consequent, scope),
        valueBinding(node.alternate, scope),
      );
    case "LogicalExpression":
      return mergedBindings(
        valueBinding(node.left, scope),
        valueBinding(node.right, scope),
      );
    case "AssignmentExpression":
      return valueBinding(node.right, scope);
    case "SequenceExpression": {
      const expressions = node.expressions;
      return valueBinding(
        Array.isArray(expressions) ? expressions.at(-1) : undefined,
        scope,
      );
    }
    default:
      return "unknown";
  }
}

/** The expression types whose value is never Bun's test `mock`. */
const OTHER_EXPRESSIONS = new Set([
  "Literal",
  "TemplateLiteral",
  "ObjectExpression",
  "ArrayExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
  "NewExpression",
  "UnaryExpression",
  "UpdateExpression",
  "ThisExpression",
]);

/** The binding an expression's value carries, when it can be told. */
function valueBinding(node: unknown, scope: Scope | undefined): Binding {
  if (!isNode(node)) return "unknown";
  if (TS_VALUE_WRAPPERS.has(node.type))
    return valueBinding(node.expression, scope);
  if (node.type === "Identifier") return identifierValue(node, scope);
  if (node.type === "MemberExpression") return memberValue(node, scope);
  if (OTHER_EXPRESSIONS.has(node.type)) return "other";
  return compoundValue(node, scope);
}

/** Adds the names a variable declaration binds and the constant strings `const` holds. */
function variableNames(node: AstNode, scope: MutableScope): void {
  const declarators = (node.declarations as AstNode[]) ?? [];
  for (const declarator of declarators)
    patternNames(declarator.id, scope, "unknown");
  for (const declarator of declarators) {
    const init = declarator.init;
    const binding =
      node.kind === "const" && isNode(init)
        ? valueBinding(init, scope)
        : "unknown";
    patternNames(declarator.id, scope, binding);
    const id = declarator.id;
    if (
      node.kind === "const" &&
      isNode(id) &&
      id.type === "Identifier" &&
      isNode(init)
    ) {
      const value = constantString(init, scope);
      if (value !== undefined) scope.constants.set(String(id.name), value);
    }
  }
}

/** The declarations whose `id` binds a name directly in its own scope. */
const NAMED_DECLARATIONS = new Set([
  "FunctionDeclaration",
  "ClassDeclaration",
  "TSEnumDeclaration",
  "TSModuleDeclaration",
  "TSImportEqualsDeclaration",
]);

/** The export declarations that continue through their `declaration`. */
const EXPORTED_DECLARATIONS = new Set([
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
]);

/** The Bun test module whose `mock` loads modules on the runtime. */
const BUN_TEST = "bun:test";

/** The binding an import declaration's specifier holds. */
function importBinding(source: string | null, specifier: AstNode): Binding {
  if (source !== BUN_TEST) return "other";
  if (
    specifier.type === "ImportSpecifier" &&
    importedName(specifier.imported) === "mock"
  )
    return "bun-mock";
  if (specifier.type === "ImportNamespaceSpecifier")
    return "bun-test-namespace";
  return "other";
}

/** The runtime names an import declaration binds. */
function importNames(node: AstNode, scope: MutableScope): void {
  if (node.importKind === "type") return;
  const source = literalText(node.source);
  for (const specifier of (node.specifiers as AstNode[]) ?? [])
    if (specifier.importKind !== "type")
      patternNames(specifier.local, scope, importBinding(source, specifier));
}

/** The runtime names a declaration binds directly in its own scope. */
function declaredNames(node: AstNode, scope: MutableScope): void {
  if (node.declare === true || node.importKind === "type") return;
  if (NAMED_DECLARATIONS.has(node.type)) patternNames(node.id, scope, "other");
  else if (node.type === "VariableDeclaration" && node.kind !== "var")
    variableNames(node, scope);
}

/** The runtime names `node` declares, including an export's declaration. */
function exportNames(node: AstNode, scope: MutableScope): void {
  if (isNode(node.declaration)) statementNames([node.declaration], scope);
}

/** The runtime names a statement list binds directly in its own scope. */
function statementNames(
  statements: readonly unknown[],
  scope: MutableScope,
): void {
  for (const statement of statements) {
    if (!isNode(statement)) continue;
    if (statement.type === "ImportDeclaration") importNames(statement, scope);
    else if (EXPORTED_DECLARATIONS.has(statement.type))
      exportNames(statement, scope);
    else declaredNames(statement, scope);
  }
}

/** The names `var` declarations hoist to the enclosing function or program scope. */
function hoistedNames(node: AstNode, scope: MutableScope): void {
  switch (node.type) {
    case "VariableDeclaration":
      if (node.declare !== true && node.kind === "var")
        variableNames(node, scope);
      return;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
    case "TSModuleDeclaration":
    case "StaticBlock":
      return;
  }
  for (const [, child] of runtimeChildren(node)) hoistedNames(child, scope);
}

type ScopeBuilder = (node: AstNode, parent: Scope | undefined) => Scope;

/** The scope a program or static block opens: its statements and hoisted `var`s. */
function bodyScope(node: AstNode, parent: Scope | undefined): Scope {
  const scope = openScope(parent);
  statementNames((node.body as unknown[]) ?? [], scope);
  hoistedNames(node, scope);
  return scope;
}

/** The scope a block opens from its statements. */
function blockScope(node: AstNode, parent: Scope | undefined): Scope {
  const scope = openScope(parent);
  statementNames((node.body as unknown[]) ?? [], scope);
  return scope;
}

/** The scope a function's name and parameters open: no body `var` is in it. */
function parameterScope(node: AstNode, parent: Scope | undefined): Scope {
  const scope = openScope(parent);
  if (node.type === "FunctionExpression") patternNames(node.id, scope, "other");
  for (const param of (node.params as unknown[]) ?? [])
    patternNames(param, scope, "unknown");
  return scope;
}

/** The scope a function body opens inside the parameters: its hoisted `var`s. */
function functionBodyScope(node: AstNode, parent: Scope | undefined): Scope {
  const scope = openScope(parent);
  if (isNode(node.body)) hoistedNames(node.body, scope);
  return scope;
}

/** Whether a node opens separate parameter and body scopes. */
function isFunction(node: AstNode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

/** The scope a catch clause opens with its parameter. */
function catchScope(node: AstNode, parent: Scope | undefined): Scope {
  const scope = openScope(parent);
  patternNames(node.param, scope, "other");
  return scope;
}

/** The scope a loop opens with a non-`var` declaration in its head. */
function loopScope(node: AstNode, parent: Scope | undefined): Scope {
  const scope = openScope(parent);
  const declaration = node.type === "ForStatement" ? node.init : node.left;
  if (
    isNode(declaration) &&
    declaration.type === "VariableDeclaration" &&
    declaration.declare !== true &&
    declaration.kind !== "var"
  )
    variableNames(declaration, scope);
  return scope;
}

/** The scope a switch opens from its cases' statements. */
function switchScope(node: AstNode, parent: Scope | undefined): Scope {
  const scope = openScope(parent);
  for (const switchCase of (node.cases as AstNode[]) ?? [])
    statementNames((switchCase.consequent as unknown[]) ?? [], scope);
  return scope;
}

/** The scope a class expression opens with its name. */
function classScope(node: AstNode, parent: Scope | undefined): Scope {
  const scope = openScope(parent);
  patternNames(node.id, scope, "other");
  return scope;
}

const SCOPE_BUILDERS: Readonly<Record<string, ScopeBuilder>> = {
  Program: bodyScope,
  StaticBlock: bodyScope,
  BlockStatement: blockScope,
  TSModuleBlock: blockScope,
  CatchClause: catchScope,
  ForStatement: loopScope,
  ForInStatement: loopScope,
  ForOfStatement: loopScope,
  SwitchStatement: switchScope,
  ClassExpression: classScope,
};

/** The scope `node` opens inside `parent`, or `parent` when it opens none. */
function childScope(
  node: AstNode,
  parent: Scope | undefined,
): Scope | undefined {
  const build = SCOPE_BUILDERS[node.type];
  return build === undefined ? parent : build(node, parent);
}

/** The name an import specifier imports: an identifier or a string literal. */
function importedName(node: unknown): string | null {
  if (!isNode(node)) return null;
  return node.type === "Identifier" ? String(node.name) : literalText(node);
}

/** How a module load resolves conditional mappings: an ESM import or a CommonJS require. */
export type LoadMode = "import" | "require";

/** A module load a node performs: its literal specifier (`null` when computed) and its mode. */
export interface RuntimeLoad {
  readonly specifier: string | null;
  readonly mode: LoadMode;
  /** Why the gate cannot inspect the load, when the load's member is computed. */
  readonly problem?: string;
}

/** The load mode a call loads a module in, or `computed-member` when a known mock's member cannot be told. */
function loaderMode(
  callee: unknown,
  scope: Scope | undefined,
): LoadMode | "computed-member" | undefined {
  if (!isNode(callee)) return undefined;
  if (callee.type === "Identifier")
    return callee.name === "require" &&
      bindingOf(scope, "require") === undefined
      ? "require"
      : undefined;
  if (callee.type !== "MemberExpression") return undefined;
  const mock = mockOf(callee.object, scope);
  if (mock === "no") return undefined;
  const property = memberName(callee, scope);
  if (property === "module") return "import";
  if (property !== null) return undefined;
  return mock === "yes" ? "computed-member" : undefined;
}

/** The load a node performs at runtime, or `undefined` when it is not an import. */
function loadOf(
  node: AstNode,
  scope: Scope | undefined,
): RuntimeLoad | undefined {
  switch (node.type) {
    case "ImportDeclaration":
      if (node.importKind === "type") return undefined;
      return { specifier: literalText(node.source), mode: "import" };
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
      if (node.exportKind === "type" || !isNode(node.source)) return undefined;
      return { specifier: literalText(node.source), mode: "import" };
    case "ImportExpression":
      return { specifier: literalText(node.source), mode: "import" };
    case "TSImportEqualsDeclaration": {
      if (node.importKind === "type") return undefined;
      const reference = node.moduleReference;
      return isNode(reference) && reference.type === "TSExternalModuleReference"
        ? { specifier: literalText(reference.expression), mode: "require" }
        : undefined;
    }
    case "CallExpression": {
      const mode = loaderMode(node.callee, scope);
      if (mode === undefined) return undefined;
      const specifier = literalText(
        (node.arguments as unknown[] | undefined)?.[0],
      );
      return mode === "computed-member"
        ? {
            specifier,
            mode: "import",
            problem:
              "calls a computed member of Bun's test mock, which the gate cannot inspect",
          }
        : { specifier, mode };
    }
    default:
      return undefined;
  }
}

const LOADERS: Record<string, Bun.JavaScriptLoader> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};

const transpilers = new Map<Bun.JavaScriptLoader, Bun.Transpiler>();

/** A transformed file's source is searched for the identifiers a runtime loader call names. */
const LOADER_NAME = /\b(?:require|mock)\b|\bimport\s*\(/u;

function transpilerFor(file: string): Bun.Transpiler | undefined {
  const loader = LOADERS[posix.extname(file)];
  if (loader === undefined) return undefined;
  let transpiler = transpilers.get(loader);
  if (transpiler === undefined) {
    transpiler = new Bun.Transpiler({ loader });
    transpilers.set(loader, transpiler);
  }
  return transpiler;
}

/** Every runtime import of `source` with its load mode. */
export function runtimeImportsOf(file: string, source: string): RuntimeLoad[] {
  if (/\.d\.[cm]?ts$/u.test(file)) return [];
  const transpiler = transpilerFor(file);
  if (transpiler === undefined) return [];
  const body = source.startsWith("#!") ? `//${source}` : source;
  let transformed: string;
  try {
    transformed = transpiler.transformSync(body);
  } catch {
    throw new UnreadableSource("Failed to scan imports");
  }
  if (!LOADER_NAME.test(transformed))
    return transpiler
      .scanImports(transformed)
      .map((entry) => ({ specifier: entry.path, mode: "import" }));
  const parsed = parseSync(file, body, { sourceType: "unambiguous" });
  if (parsed.errors.length > 0)
    throw new UnreadableSource("Failed to scan imports");
  const program = parsed.program as unknown as AstNode;
  const found: RuntimeLoad[] = [];
  const visit = (node: AstNode, scope: Scope | undefined): void => {
    if (isFunction(node)) {
      const params = parameterScope(node, scope);
      const body = functionBodyScope(node, params);
      for (const [key, child] of runtimeChildren(node))
        visit(child, key === "body" ? body : params);
      return;
    }
    const inner = childScope(node, scope);
    const load = loadOf(node, inner);
    if (load !== undefined) found.push(load);
    for (const [key, child] of runtimeChildren(node))
      visit(
        child,
        node.type === "SwitchStatement" && key === "discriminant"
          ? scope
          : inner,
      );
  };
  visit(program, undefined);
  return found;
}
