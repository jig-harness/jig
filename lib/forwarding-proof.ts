// Scope: the preservation half of the hub telemetry inventory's forwarding
// rule (scripts/check-hub-telemetry.ts). A value reaches the observability
// port through a parameter; this module decides, from the AST alone, whether
// the forwarding body can change or replace it. Nothing here knows which
// member is the port's — the caller supplies `isEventCall` — so the rule is
// one definition, not a second copy of the emission boundary.
import { type AstNode, isNode } from "../scripts/check-throws.ts";
import {
  annotationOf,
  nearestParameter,
  treeNodes,
} from "./hub-event-names.ts";

/** A parameter, and the function that declares it. */
export interface ForwardParameter {
  readonly fn: AstNode;
  readonly index: number;
  readonly annotation: string | null;
}

/** How deep a chain of forwarding functions the proof follows. */
export const MAX_FORWARD_DEPTH = 8;

/**
 * What the proof reads: the file's source and program, and how to tell a
 * call of the emission target from any other call.
 */
export interface ForwardingContext {
  readonly source: string;
  readonly program: unknown;
  readonly isEventCall: (node: AstNode) => boolean;
}

/** The name a forwarding parameter was declared with. */
function parameterName(parameter: ForwardParameter): string {
  const declared = (parameter.fn.params as AstNode[])[parameter.index];
  return isNode(declared) && declared.type === "Identifier"
    ? String(declared.name)
    : "";
}

/**
 * Whether an identifier spells a member or property name rather than
 * naming a binding: the `event` in `.event` or `{ event: ... }` is text,
 * not a use of a parameter of that name. A shorthand property's value is
 * still a use.
 */
function namesNoBinding(node: AstNode, ancestors: readonly AstNode[]): boolean {
  const parent = ancestors[ancestors.length - 1];
  if (parent === undefined) return false;
  if (
    parent.type === "MemberExpression" &&
    parent.property === node &&
    !parent.computed
  )
    return true;
  if (parent.type !== "Property" || parent.key !== node || parent.computed)
    return false;
  return parent.value !== node;
}

/**
 * Whether every use of a forwarding parameter in its function preserves the
 * event it names: a read of one of its members, a spread that copies it, or
 * an argument to the emission target or to a file-local function that
 * preserves it in turn. A write, a rebinding, a return, or an argument to
 * anything this proof cannot read can change or replace the event, so it is
 * refused.
 */
export function preservesParameter(
  parameter: ForwardParameter,
  context: ForwardingContext,
  depth: number,
): boolean {
  if (depth > MAX_FORWARD_DEPTH) return false;
  const name = parameterName(parameter);
  if (name === "") return false;
  const declared = (parameter.fn.params as AstNode[])[parameter.index];
  for (const { node, ancestors } of treeNodes(parameter.fn)) {
    if (node.type !== "Identifier" || String(node.name) !== name) continue;
    if (node === declared || namesNoBinding(node, ancestors)) continue;
    const resolved = nearestParameter(name, ancestors, context.source);
    if (
      resolved === null ||
      resolved.fn !== parameter.fn ||
      resolved.index !== parameter.index
    )
      continue;
    if (!preservingUse(node, ancestors, context, depth)) return false;
  }
  return true;
}

/** Whether one use of a preserved parameter leaves the event unchanged. */
function preservingUse(
  node: AstNode,
  ancestors: readonly AstNode[],
  context: ForwardingContext,
  depth: number,
): boolean {
  const parent = ancestors[ancestors.length - 1];
  if (parent === undefined) return false;
  if (parent.type === "MemberExpression") {
    if (parent.object !== node) return false;
    return !memberIsWritten(parent, ancestors);
  }
  if (parent.type === "SpreadElement") return parent.argument === node;
  if (parent.type !== "CallExpression") return false;
  const index = (parent.arguments as AstNode[]).indexOf(node);
  if (index < 0) return false;
  if (context.isEventCall(parent)) return index === 1;
  const callee = isNode(parent.callee) ? parent.callee : null;
  if (callee === null || callee.type !== "Identifier") return false;
  const forwarded = localForwardParameter(String(callee.name), index, context);
  return (
    forwarded !== null && preservesParameter(forwarded, context, depth + 1)
  );
}

/**
 * Whether a member access is written: it stands in a target position of an
 * assignment, an update or a delete. A target position is reached through
 * the pattern nodes a destructuring assignment nests it in, not through the
 * member's immediate parent alone, so `({ name: event.name } = …)` writes
 * the member just as `event.name = …` does.
 */
function memberIsWritten(
  member: AstNode,
  ancestors: readonly AstNode[],
): boolean {
  let target: AstNode = member;
  for (let at = ancestors.length - 2; at >= 0; at--) {
    const parent = ancestors[at];
    if (parent === undefined) return false;
    if (parent.type === "AssignmentExpression") return parent.left === target;
    if (parent.type === "ForInStatement" || parent.type === "ForOfStatement")
      return parent.left === target;
    if (parent.type === "UpdateExpression") return parent.argument === target;
    if (
      parent.type === "UnaryExpression" &&
      String(parent.operator) === "delete"
    )
      return parent.argument === target;
    if (!isPatternStep(parent, target)) return false;
    target = parent;
  }
  return false;
}

/** Whether a destructuring pattern node wraps `target` as one of its
 * elements, so the write check can walk out through it. */
function isPatternStep(parent: AstNode, target: AstNode): boolean {
  if (parent.type === "Property") return parent.value === target;
  if (parent.type === "AssignmentPattern") return parent.left === target;
  if (parent.type === "RestElement") return parent.argument === target;
  return (
    parent.type === "ObjectPattern" ||
    parent.type === "ArrayPattern" ||
    parent.type === "ParenthesizedExpression"
  );
}

/** The parameter at `index` of the file-local function `name`, null when the
 * function is not a local declaration this proof can read. */
function localForwardParameter(
  name: string,
  index: number,
  context: ForwardingContext,
): ForwardParameter | null {
  for (const { node } of treeNodes(context.program)) {
    const fn = declaredFunction(node, name);
    if (fn === null) continue;
    const parameter = ((fn.params as AstNode[] | undefined) ?? [])[index];
    if (!isNode(parameter) || parameter.type !== "Identifier") return null;
    return {
      fn,
      index,
      annotation: annotationOf(parameter, context.source),
    };
  }
  return null;
}

/** The function a node binds to `name`, or null when it binds none. */
function declaredFunction(node: AstNode, name: string): AstNode | null {
  if (node.type === "FunctionDeclaration")
    return isNode(node.id) && String(node.id.name) === name ? node : null;
  if (node.type !== "VariableDeclarator" || !isNode(node.init)) return null;
  if (
    !isNode(node.id) ||
    node.id.type !== "Identifier" ||
    String(node.id.name) !== name
  )
    return null;
  const init = node.init;
  return init.type === "ArrowFunctionExpression" ||
    init.type === "FunctionExpression"
    ? init
    : null;
}
