/**
 * The isolation gate's syntax scan: the runtime module loads a source file
 * performs, and the lexical bindings that decide them.
 *
 * A `require` or `mock.module` call is a module load unless an enclosing scope
 * binds `require`, or binds `mock` to something other than Bun's test `mock`
 * imported from `bun:test` (imported under any alias, or through a `bun:test`
 * namespace member); a parameter initializer sees the parameters, not the
 * function body's hoisted `var`s, and a `switch` discriminant is evaluated
 * outside its cases' scope. Every file whose transpiled source names
 * `require` or `mock`, or calls `import(`, is parsed and visited, so every
 * member spelling (`mock.module`, `mock["module"]`, `mock["\x6dodule"]`,
 * ``mock[`module`]``) is read as a module load; a file naming none of them
 * can carry only static imports and re-exports.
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
type Binding = "other" | "bun-mock" | "bun-test-namespace";

function patternNames(
  pattern: unknown,
  into: Map<string, Binding>,
  binding: Binding = "other",
): void {
  if (!isNode(pattern)) return;
  if (pattern.type === "Identifier") {
    into.set(String(pattern.name), binding);
    return;
  }
  if (pattern.type === "TSParameterProperty") {
    patternNames(pattern.parameter, into, binding);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    patternNames(pattern.left, into, binding);
    return;
  }
  if (pattern.type === "RestElement") {
    patternNames(pattern.argument, into, binding);
    return;
  }
  for (const child of bindingChildren(pattern))
    patternNames(child, into, binding);
}

/** A lexical scope: what each name it binds holds, and the scope that encloses it. */
interface Scope {
  readonly names: ReadonlyMap<string, Binding>;
  readonly parent: Scope | undefined;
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

/** Adds the names a variable declaration binds. */
function variableNames(node: AstNode, into: Map<string, Binding>): void {
  for (const declarator of (node.declarations as AstNode[]) ?? [])
    patternNames(declarator.id, into);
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
    propertyName(specifier.imported) === "mock"
  )
    return "bun-mock";
  if (specifier.type === "ImportNamespaceSpecifier")
    return "bun-test-namespace";
  return "other";
}

/** The runtime names an import declaration binds. */
function importNames(node: AstNode, into: Map<string, Binding>): void {
  if (node.importKind === "type") return;
  const source = literalText(node.source);
  for (const specifier of (node.specifiers as AstNode[]) ?? [])
    if (specifier.importKind !== "type")
      patternNames(specifier.local, into, importBinding(source, specifier));
}

/** The runtime names a declaration binds directly in its own scope. */
function declaredNames(node: AstNode, into: Map<string, Binding>): void {
  if (node.declare === true || node.importKind === "type") return;
  if (NAMED_DECLARATIONS.has(node.type)) patternNames(node.id, into);
  else if (node.type === "VariableDeclaration" && node.kind !== "var")
    variableNames(node, into);
}

/** The runtime names `node` declares, including an export's declaration. */
function exportNames(node: AstNode, into: Map<string, Binding>): void {
  if (isNode(node.declaration)) statementNames([node.declaration], into);
}

/** The runtime names a statement list binds directly in its own scope. */
function statementNames(
  statements: readonly unknown[],
  into: Map<string, Binding>,
): void {
  for (const statement of statements) {
    if (!isNode(statement)) continue;
    if (statement.type === "ImportDeclaration") importNames(statement, into);
    else if (EXPORTED_DECLARATIONS.has(statement.type))
      exportNames(statement, into);
    else declaredNames(statement, into);
  }
}

/** The names `var` declarations hoist to the enclosing function or program scope. */
function hoistedNames(node: AstNode, into: Map<string, Binding>): void {
  switch (node.type) {
    case "VariableDeclaration":
      if (node.declare !== true && node.kind === "var")
        variableNames(node, into);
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
  for (const [, child] of runtimeChildren(node)) hoistedNames(child, into);
}

type ScopeBuilder = (node: AstNode, parent: Scope | undefined) => Scope;

/** The scope a program or static block opens: its statements and hoisted `var`s. */
function bodyScope(node: AstNode, parent: Scope | undefined): Scope {
  const names = new Map<string, Binding>();
  statementNames((node.body as unknown[]) ?? [], names);
  hoistedNames(node, names);
  return { names, parent };
}

/** The scope a block opens from its statements. */
function blockScope(node: AstNode, parent: Scope | undefined): Scope {
  const names = new Map<string, Binding>();
  statementNames((node.body as unknown[]) ?? [], names);
  return { names, parent };
}

/** The scope a function's name and parameters open: no body `var` is in it. */
function parameterScope(node: AstNode, parent: Scope | undefined): Scope {
  const names = new Map<string, Binding>();
  if (node.type === "FunctionExpression") patternNames(node.id, names);
  for (const param of (node.params as unknown[]) ?? [])
    patternNames(param, names);
  return { names, parent };
}

/** The scope a function body opens inside the parameters: its hoisted `var`s. */
function functionBodyScope(node: AstNode, parent: Scope | undefined): Scope {
  const names = new Map<string, Binding>();
  if (isNode(node.body)) hoistedNames(node.body, names);
  return { names, parent };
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
  const names = new Map<string, Binding>();
  patternNames(node.param, names);
  return { names, parent };
}

/** The scope a loop opens with a non-`var` declaration in its head. */
function loopScope(node: AstNode, parent: Scope | undefined): Scope {
  const names = new Map<string, Binding>();
  const declaration = node.type === "ForStatement" ? node.init : node.left;
  if (
    isNode(declaration) &&
    declaration.type === "VariableDeclaration" &&
    declaration.declare !== true &&
    declaration.kind !== "var"
  )
    variableNames(declaration, names);
  return { names, parent };
}

/** The scope a switch opens from its cases' statements. */
function switchScope(node: AstNode, parent: Scope | undefined): Scope {
  const names = new Map<string, Binding>();
  for (const switchCase of (node.cases as AstNode[]) ?? [])
    statementNames((switchCase.consequent as unknown[]) ?? [], names);
  return { names, parent };
}

/** The scope a class expression opens with its name. */
function classScope(node: AstNode, parent: Scope | undefined): Scope {
  const names = new Map<string, Binding>();
  patternNames(node.id, names);
  return { names, parent };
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

function propertyName(node: unknown): string | null {
  if (!isNode(node)) return null;
  return node.type === "Identifier" ? String(node.name) : literalText(node);
}

/** How a module load resolves conditional mappings: an ESM import or a CommonJS require. */
export type LoadMode = "import" | "require";

/** A module load a node performs: its literal specifier (`null` when computed) and its mode. */
export interface RuntimeLoad {
  readonly specifier: string | null;
  readonly mode: LoadMode;
}

/** Whether a node names Bun's test `mock`: the global, a `bun:test` import or alias, or its namespace member. */
function isBunMock(node: unknown, scope: Scope | undefined): boolean {
  if (!isNode(node)) return false;
  if (node.type === "Identifier") {
    const binding = bindingOf(scope, String(node.name));
    if (binding !== undefined)
      return binding === "bun-mock" || binding === "bun-test-namespace";
    return node.name === "mock";
  }
  return (
    node.type === "MemberExpression" &&
    isNode(node.object) &&
    node.object.type === "Identifier" &&
    bindingOf(scope, String(node.object.name)) === "bun-test-namespace" &&
    propertyName(node.property) === "mock"
  );
}

/** The load mode a call loads a module in: a `require` or `mock.module` no enclosing scope redefines. */
function loaderMode(
  callee: unknown,
  scope: Scope | undefined,
): LoadMode | undefined {
  if (!isNode(callee)) return undefined;
  if (callee.type === "Identifier")
    return callee.name === "require" &&
      bindingOf(scope, "require") === undefined
      ? "require"
      : undefined;
  return callee.type === "MemberExpression" &&
    propertyName(callee.property) === "module" &&
    isBunMock(callee.object, scope)
    ? "import"
    : undefined;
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
      return mode === undefined
        ? undefined
        : {
            specifier: literalText(
              (node.arguments as unknown[] | undefined)?.[0],
            ),
            mode,
          };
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
