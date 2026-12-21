// Scope: AST walking and lexical scope resolution for runtime-shadowable names
// in built artifacts (`artifact-check.ts`). Narrowing `eslint-scope` analysis to
// top-level statements that declare a shadowable name avoids analyzing entire
// megabyte bundles when no top-level declaration can shadow across statements.
import { analyze } from "eslint-scope";

export type AstNode = { type: string; [key: string]: unknown };

export function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

function forEachChild(node: AstNode, run: (child: AstNode) => void): void {
  for (const key in node) {
    if (key === "type" || key === "start" || key === "end") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) run(item);
    } else if (isNode(value)) run(value);
  }
}

export function walkAst(
  node: AstNode,
  visit: (node: AstNode, parent: AstNode | undefined) => void,
  parent?: AstNode,
): void {
  visit(node, parent);
  forEachChild(node, (child) => walkAst(child, visit, node));
}

/** The names the global object answers to. */
export const GLOBAL_NAMES = new Set(["globalThis", "self", "global"]);

/** The objects whose members reach the network, a process or a module. */
export const ROOT_NAMES = new Set([...GLOBAL_NAMES, "Bun", "process"]);

/**
 * The runtime's names that code also gives its own variables. A loader is not
 * one: the bundler declares `__require` for the runtime's.
 */
const SHADOWABLE = new Set([...ROOT_NAMES, "module"]);

type Variable = ReturnType<
  typeof analyze
>["scopes"][number]["variables"][number];

/** A script's top-level `var`: CommonJS keeps the runtime's value under it. */
const isRuntimeVar = (variable: Variable): boolean =>
  variable.scope.block.type === "Program" &&
  variable.defs.every(
    (def) => def.type === "Variable" && def.parent?.kind === "var",
  );

function propertyBindsShadowable(prop: unknown): boolean {
  if (!isNode(prop)) return false;
  return bindsShadowable(
    prop.type === "RestElement" ? prop.argument : prop.value,
  );
}

const PATTERN_CHECKERS: Readonly<Record<string, (node: AstNode) => boolean>> = {
  Identifier: (node) =>
    typeof node.name === "string" && SHADOWABLE.has(node.name),
  RestElement: (node) => bindsShadowable(node.argument),
  AssignmentPattern: (node) => bindsShadowable(node.left),
  ArrayPattern: (node) =>
    Array.isArray(node.elements) && node.elements.some(bindsShadowable),
  ObjectPattern: (node) =>
    Array.isArray(node.properties) &&
    node.properties.some(propertyBindsShadowable),
};

function bindsShadowable(pattern: unknown): boolean {
  if (!isNode(pattern)) return false;
  return PATTERN_CHECKERS[pattern.type]?.(pattern) ?? false;
}

const SCOPE_BOUNDARY = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "StaticBlock",
]);

const TOP_LEVEL_ID_DECLS = new Set([
  "VariableDeclarator",
  "FunctionDeclaration",
  "ClassDeclaration",
]);

const IMPORT_SPECIFIERS = new Set([
  "ImportSpecifier",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
]);

const EXPR_ID_DECLS = new Set(["FunctionExpression", "ClassExpression"]);

type BindScope = "none" | "local" | "top";

function hasLocalBind(node: AstNode): boolean {
  const { type } = node;
  if (EXPR_ID_DECLS.has(type)) return bindsShadowable(node.id);
  if (type === "CatchClause") return bindsShadowable(node.param);
  return Array.isArray(node.params) && node.params.some(bindsShadowable);
}

function bindKind(node: AstNode, inFn: boolean): BindScope {
  const { type } = node;
  if (TOP_LEVEL_ID_DECLS.has(type) && bindsShadowable(node.id))
    return inFn ? "local" : "top";
  if (IMPORT_SPECIFIERS.has(type) && bindsShadowable(node.local)) return "top";
  return hasLocalBind(node) ? "local" : "none";
}

function classifyStatement(stmt: AstNode): BindScope {
  let result: BindScope = "none";
  const scan = (node: AstNode, inFn: boolean): void => {
    const kind = bindKind(node, inFn);
    if (kind === "top") {
      result = "top";
      return;
    }
    if (kind === "local") result = "local";
    const childInFn = inFn || SCOPE_BOUNDARY.has(node.type);
    forEachChild(node, (child) => {
      if (result !== "top") scan(child, childInFn);
    });
  };
  scan(stmt, false);
  return result;
}

/**
 * Narrow `program` to only the top-level statements that declare a shadowable
 * name when no top-level declaration can shadow across statements.
 */
function shadowableScopeTarget(program: AstNode): AstNode | null {
  const body = Array.isArray(program.body) ? (program.body as AstNode[]) : [];
  const matching: AstNode[] = [];
  for (const stmt of body) {
    const kind = classifyStatement(stmt);
    if (kind === "top") return program;
    if (kind === "local") matching.push(stmt);
  }
  return matching.length === 0 ? null : { ...program, body: matching };
}

/** Where each of the code's own variables is declared and read. */
function ownNameStarts(program: AstNode, isModule: boolean): Set<unknown> {
  const target = shadowableScopeTarget(program);
  if (target === null) return new Set();
  // CommonJS runs a script inside a function, so it gets that scope here too.
  const { scopes } = analyze(
    target as unknown as Parameters<typeof analyze>[0],
    {
      ecmaVersion: 2026,
      sourceType: isModule ? "module" : "script",
      nodejsScope: !isModule,
    },
  );
  const own = scopes
    .flatMap((scope) => scope.variables)
    .filter(
      (variable) =>
        SHADOWABLE.has(variable.name) &&
        variable.defs.length > 0 &&
        (isModule || !isRuntimeVar(variable)),
    );
  return new Set(
    own
      .flatMap((variable) => [
        ...variable.identifiers,
        ...variable.references.map((reference) => reference.identifier),
      ])
      .map((identifier) => identifier.range?.[0]),
  );
}

/**
 * Renames each of the runtime's names where the code declares its own, so that
 * no check below takes the variable for the runtime's object. What the runtime
 * hands such a variable is refused where it is handed over. An identifier is
 * matched by its position, which a shorthand property's key shares.
 */
export function renameDeclaredNames(program: AstNode, isModule: boolean): void {
  const own = ownNameStarts(program, isModule);
  if (own.size === 0) return;
  walkAst(program, (node) => {
    if (
      node.type === "Identifier" &&
      typeof node.name === "string" &&
      SHADOWABLE.has(node.name) &&
      own.has(node.start)
    )
      node.name = `${node.name} (declared)`;
  });
}
