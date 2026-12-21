// Scope: lightweight lexical scope tracker over oxc-parser's ESTree AST.
// Identifies the character start offsets of user-declared bindings and
// references for a small set of shadowable runtime names without constructing
// full scope/variable graphs for every identifier in large bundles.
export type AstNode = { type: string; [key: string]: unknown };

export function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

/** Walks every AST node in pre-order without allocating intermediate child arrays. */
export function walkAst(
  node: AstNode,
  visit: (node: AstNode, parent: AstNode | undefined) => void,
  parent?: AstNode,
): void {
  visit(node, parent);
  for (const key in node) {
    if (key === "type" || key === "start" || key === "end" || key === "range")
      continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        if (isNode(item)) walkAst(item, visit, node);
      }
    } else if (isNode(value)) {
      walkAst(value, visit, node);
    }
  }
}

interface Scope {
  readonly parent: Scope | undefined;
  readonly isProgram: boolean;
  names: Map<string, boolean> | undefined;
}

interface Context {
  readonly isModule: boolean;
  readonly tracked: ReadonlySet<string>;
  readonly own: Set<number>;
}

const childScope = (parent: Scope | undefined, isProgram = false): Scope => ({
  parent,
  isProgram,
  names: undefined,
});

function declareName(
  scope: Scope,
  name: string,
  isVar: boolean,
  ctx: Context,
): void {
  if (!ctx.tracked.has(name)) return;
  scope.names ??= new Map();
  if (!ctx.isModule && scope.isProgram && isVar) {
    if (!scope.names.has(name)) scope.names.set(name, false);
    return;
  }
  scope.names.set(name, true);
}

function resolveOwn(scope: Scope, name: string): boolean {
  for (
    let current: Scope | undefined = scope;
    current;
    current = current.parent
  )
    if (current.names?.has(name)) return current.names.get(name) ?? false;
  return false;
}

function recordIfOwn(node: AstNode, scope: Scope, ctx: Context): void {
  if (
    node.type === "Identifier" &&
    typeof node.name === "string" &&
    typeof node.start === "number" &&
    ctx.tracked.has(node.name) &&
    resolveOwn(scope, node.name)
  ) {
    ctx.own.add(node.start);
  }
}

function declarePattern(
  node: unknown,
  scope: Scope,
  isVar: boolean,
  ctx: Context,
): void {
  if (!isNode(node)) return;
  switch (node.type) {
    case "Identifier":
      if (typeof node.name === "string")
        declareName(scope, node.name, isVar, ctx);
      return;
    case "AssignmentPattern":
      declarePattern(node.left, scope, isVar, ctx);
      return;
    case "RestElement":
      declarePattern(node.argument, scope, isVar, ctx);
      return;
    case "ArrayPattern":
      declareList(node.elements, scope, isVar, ctx);
      return;
    case "ObjectPattern":
      declareObjectPattern(node.properties, scope, isVar, ctx);
      return;
    default:
      return;
  }
}

function declareList(
  items: unknown,
  scope: Scope,
  isVar: boolean,
  ctx: Context,
): void {
  if (!Array.isArray(items)) return;
  for (let i = 0; i < items.length; i += 1)
    declarePattern(items[i], scope, isVar, ctx);
}

function declareObjectPattern(
  properties: unknown,
  scope: Scope,
  isVar: boolean,
  ctx: Context,
): void {
  if (!Array.isArray(properties)) return;
  for (const prop of properties) {
    if (!isNode(prop)) continue;
    declarePattern(
      prop.type === "RestElement" ? prop.argument : prop.value,
      scope,
      isVar,
      ctx,
    );
  }
}

function declareDeclarators(
  node: AstNode,
  scope: Scope,
  isVar: boolean,
  ctx: Context,
): void {
  const decls = node.declarations;
  if (!Array.isArray(decls)) return;
  for (const decl of decls)
    if (isNode(decl)) declarePattern(decl.id, scope, isVar, ctx);
}

function hoistVarsInList(list: unknown, scope: Scope, ctx: Context): void {
  if (!Array.isArray(list)) return;
  for (const item of list) hoistVars(item, scope, ctx);
}

const VAR_STMT_CHILDREN: Readonly<Record<string, readonly string[]>> = {
  BlockStatement: ["body"],
  IfStatement: ["consequent", "alternate"],
  LabeledStatement: ["body"],
  WithStatement: ["body"],
  WhileStatement: ["body"],
  DoWhileStatement: ["body"],
  ForStatement: ["init", "body"],
  ForInStatement: ["left", "body"],
  ForOfStatement: ["left", "body"],
  SwitchStatement: ["cases"],
  SwitchCase: ["consequent"],
  TryStatement: ["block", "handler", "finalizer"],
  CatchClause: ["body"],
  ExportNamedDeclaration: ["declaration"],
  ExportDefaultDeclaration: ["declaration"],
};

function hoistVars(node: unknown, scope: Scope, ctx: Context): void {
  if (!isNode(node)) return;
  if (node.type === "VariableDeclaration") {
    if (node.kind === "var") declareDeclarators(node, scope, true, ctx);
    return;
  }
  const fields = VAR_STMT_CHILDREN[node.type];
  if (!fields) return;
  for (const field of fields) {
    const child = node[field];
    if (Array.isArray(child)) hoistVarsInList(child, scope, ctx);
    else hoistVars(child, scope, ctx);
  }
}

function hoistImportSpecifiers(
  specifiers: unknown,
  scope: Scope,
  ctx: Context,
): void {
  if (!Array.isArray(specifiers)) return;
  for (const spec of specifiers)
    if (
      isNode(spec) &&
      isNode(spec.local) &&
      typeof spec.local.name === "string"
    )
      declareName(scope, spec.local.name, false, ctx);
}

function hoistLexicalStmt(node: unknown, scope: Scope, ctx: Context): void {
  if (!isNode(node)) return;
  if (node.type === "VariableDeclaration") {
    if (node.kind !== "var") declareDeclarators(node, scope, false, ctx);
    return;
  }
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
    if (isNode(node.id) && typeof node.id.name === "string")
      declareName(scope, node.id.name, false, ctx);
    return;
  }
  if (node.type === "ImportDeclaration") {
    hoistImportSpecifiers(node.specifiers, scope, ctx);
    return;
  }
  if (
    node.type === "ExportNamedDeclaration" ||
    node.type === "ExportDefaultDeclaration"
  ) {
    hoistLexicalStmt(node.declaration, scope, ctx);
  }
}

function hoistLexicalList(list: unknown, scope: Scope, ctx: Context): void {
  if (!Array.isArray(list)) return;
  for (let i = 0; i < list.length; i += 1)
    hoistLexicalStmt(list[i], scope, ctx);
}

function visitBindingPattern(node: unknown, scope: Scope, ctx: Context): void {
  if (!isNode(node)) return;
  switch (node.type) {
    case "Identifier":
      recordIfOwn(node, scope, ctx);
      return;
    case "AssignmentPattern":
      visitBindingPattern(node.left, scope, ctx);
      visitNode(node.right, scope, ctx);
      return;
    case "RestElement":
      visitBindingPattern(node.argument, scope, ctx);
      return;
    case "ArrayPattern":
      visitBindingList(node.elements, scope, ctx);
      return;
    case "ObjectPattern":
      visitBindingObject(node.properties, scope, ctx);
      return;
    default:
      return;
  }
}

function visitBindingList(items: unknown, scope: Scope, ctx: Context): void {
  if (!Array.isArray(items)) return;
  for (let i = 0; i < items.length; i += 1)
    visitBindingPattern(items[i], scope, ctx);
}

function visitBindingObject(
  properties: unknown,
  scope: Scope,
  ctx: Context,
): void {
  if (!Array.isArray(properties)) return;
  for (const prop of properties) {
    if (!isNode(prop)) continue;
    if (prop.type === "RestElement") {
      visitBindingPattern(prop.argument, scope, ctx);
      continue;
    }
    if (prop.computed === true) visitNode(prop.key, scope, ctx);
    visitBindingPattern(prop.value, scope, ctx);
  }
}

function visitList(items: unknown, scope: Scope, ctx: Context): void {
  if (!Array.isArray(items)) return;
  for (let i = 0; i < items.length; i += 1) visitNode(items[i], scope, ctx);
}

function visitFunction(node: AstNode, outer: Scope, ctx: Context): void {
  let enclosing = outer;
  if (node.type === "FunctionDeclaration" && isNode(node.id)) {
    if (typeof node.id.name === "string")
      declareName(outer, node.id.name, false, ctx);
    recordIfOwn(node.id, outer, ctx);
  } else if (node.type === "FunctionExpression" && isNode(node.id)) {
    enclosing = childScope(outer);
    if (typeof node.id.name === "string")
      declareName(enclosing, node.id.name, false, ctx);
    recordIfOwn(node.id, enclosing, ctx);
  }
  const paramScope = childScope(enclosing);
  declareList(node.params, paramScope, false, ctx);
  visitBindingList(node.params, paramScope, ctx);
  const bodyScope = childScope(paramScope);
  if (isNode(node.body) && node.body.type === "BlockStatement") {
    hoistVarsInList(node.body.body, bodyScope, ctx);
    hoistLexicalList(node.body.body, bodyScope, ctx);
    visitList(node.body.body, bodyScope, ctx);
  } else {
    visitNode(node.body, bodyScope, ctx);
  }
}

function visitClass(node: AstNode, outer: Scope, ctx: Context): void {
  if (node.type === "ClassDeclaration" && isNode(node.id))
    recordIfOwn(node.id, outer, ctx);
  const classScope = childScope(outer);
  if (isNode(node.id) && typeof node.id.name === "string") {
    declareName(classScope, node.id.name, false, ctx);
    if (node.type === "ClassExpression") recordIfOwn(node.id, classScope, ctx);
  }
  visitNode(node.superClass, classScope, ctx);
  visitNode(node.body, classScope, ctx);
}

function visitSwitch(node: AstNode, outer: Scope, ctx: Context): void {
  visitNode(node.discriminant, outer, ctx);
  const switchScope = childScope(outer);
  const cases = node.cases;
  if (!Array.isArray(cases)) return;
  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    if (isNode(item)) hoistLexicalList(item.consequent, switchScope, ctx);
  }
  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    if (!isNode(item)) continue;
    visitNode(item.test, switchScope, ctx);
    visitList(item.consequent, switchScope, ctx);
  }
}

function visitFor(node: AstNode, outer: Scope, ctx: Context): void {
  const forScope = childScope(outer);
  const head = node.type === "ForStatement" ? node.init : node.left;
  if (
    isNode(head) &&
    head.type === "VariableDeclaration" &&
    head.kind !== "var"
  )
    hoistLexicalStmt(head, forScope, ctx);
  visitNode(head, forScope, ctx);
  if (node.type === "ForStatement") {
    visitNode(node.test, forScope, ctx);
    visitNode(node.update, forScope, ctx);
  } else {
    visitNode(node.right, forScope, ctx);
  }
  visitNode(node.body, forScope, ctx);
}

function visitCatch(node: AstNode, outer: Scope, ctx: Context): void {
  if (!isNode(node.param)) {
    visitNode(node.body, outer, ctx);
    return;
  }
  const catchScope = childScope(outer);
  declarePattern(node.param, catchScope, false, ctx);
  visitBindingPattern(node.param, catchScope, ctx);
  visitNode(node.body, catchScope, ctx);
}

function visitVariableDeclaration(
  node: AstNode,
  scope: Scope,
  ctx: Context,
): void {
  const decls = node.declarations;
  if (!Array.isArray(decls)) return;
  for (let i = 0; i < decls.length; i += 1) {
    const decl = decls[i];
    if (!isNode(decl)) continue;
    visitBindingPattern(decl.id, scope, ctx);
    visitNode(decl.init, scope, ctx);
  }
}

function visitPropertyLike(node: AstNode, scope: Scope, ctx: Context): void {
  if (node.computed === true) visitNode(node.key, scope, ctx);
  if (node.type === "PropertyDefinition" || node.type === "AccessorProperty") {
    if (isNode(node.value)) visitNode(node.value, childScope(scope), ctx);
    return;
  }
  visitNode(node.value, scope, ctx);
}

function recordSpecifierLocals(
  specifiers: unknown,
  scope: Scope,
  ctx: Context,
): void {
  if (!Array.isArray(specifiers)) return;
  for (const spec of specifiers)
    if (isNode(spec) && isNode(spec.local)) recordIfOwn(spec.local, scope, ctx);
}

function visitExportNamed(node: AstNode, scope: Scope, ctx: Context): void {
  if (isNode(node.declaration)) {
    visitNode(node.declaration, scope, ctx);
    return;
  }
  if (node.source === null || node.source === undefined)
    recordSpecifierLocals(node.specifiers, scope, ctx);
}

function visitImport(node: AstNode, scope: Scope, ctx: Context): void {
  recordSpecifierLocals(node.specifiers, scope, ctx);
}

type NodeVisitor = (node: AstNode, scope: Scope, ctx: Context) => void;

const VISITORS: Readonly<Record<string, NodeVisitor>> = {
  Identifier: recordIfOwn,
  FunctionDeclaration: visitFunction,
  FunctionExpression: visitFunction,
  ArrowFunctionExpression: visitFunction,
  ClassDeclaration: visitClass,
  ClassExpression: visitClass,
  SwitchStatement: visitSwitch,
  ForStatement: visitFor,
  ForInStatement: visitFor,
  ForOfStatement: visitFor,
  CatchClause: visitCatch,
  VariableDeclaration: visitVariableDeclaration,
  Property: visitPropertyLike,
  MethodDefinition: visitPropertyLike,
  PropertyDefinition: visitPropertyLike,
  AccessorProperty: visitPropertyLike,
  ImportDeclaration: visitImport,
  ExportNamedDeclaration: visitExportNamed,
  ExportAllDeclaration: () => undefined,
  MetaProperty: () => undefined,
  BreakStatement: () => undefined,
  ContinueStatement: () => undefined,
  PrivateIdentifier: () => undefined,
  BlockStatement(node, outer, ctx) {
    const blockScope = childScope(outer);
    hoistLexicalList(node.body, blockScope, ctx);
    visitList(node.body, blockScope, ctx);
  },
  StaticBlock(node, outer, ctx) {
    const staticScope = childScope(outer);
    hoistVarsInList(node.body, staticScope, ctx);
    hoistLexicalList(node.body, staticScope, ctx);
    visitList(node.body, staticScope, ctx);
  },
  MemberExpression(node, scope, ctx) {
    visitNode(node.object, scope, ctx);
    if (node.computed === true) visitNode(node.property, scope, ctx);
  },
  LabeledStatement(node, scope, ctx) {
    visitNode(node.body, scope, ctx);
  },
  WithStatement(node, scope, ctx) {
    visitNode(node.object, scope, ctx);
    // Conservatively mask outer bindings inside `with` so dynamic object
    // properties cannot disguise a runtime global.
    visitNode(node.body, childScope(undefined), ctx);
  },
};

function visitGeneric(node: AstNode, scope: Scope, ctx: Context): void {
  for (const key in node) {
    if (key === "type" || key === "start" || key === "end" || key === "range")
      continue;
    const value = node[key];
    if (Array.isArray(value)) visitList(value, scope, ctx);
    else if (isNode(value)) visitNode(value, scope, ctx);
  }
}

function visitNode(node: unknown, scope: Scope, ctx: Context): void {
  if (!isNode(node)) return;
  const visitor = VISITORS[node.type];
  if (visitor) visitor(node, scope, ctx);
  else visitGeneric(node, scope, ctx);
}

/**
 * Returns the character start offsets of every identifier in `program` that
 * declares or references a user-declared variable whose name is in `tracked`.
 * In CommonJS scripts (`isModule === false`), a top-level `var` with no
 * non-`var` binding keeps the runtime's value under it and is excluded.
 */
export function ownNameStarts(
  program: AstNode,
  isModule: boolean,
  tracked: ReadonlySet<string>,
): Set<number> {
  const ctx: Context = { isModule, tracked, own: new Set() };
  const root = childScope(undefined, true);
  hoistVarsInList(program.body, root, ctx);
  hoistLexicalList(program.body, root, ctx);
  visitList(program.body, root, ctx);
  return ctx.own;
}
