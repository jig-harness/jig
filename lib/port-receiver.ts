// Scope: whether a call's receiver is the hub's observability port. The
// emission boundary and its forwarding proof (scripts/check-hub-telemetry.ts,
// lib/forwarding-proof.ts) trust only a receiver they can prove is the port:
// an `event` member of anything else belongs to a function that may change the
// event it is handed, so passing an event to it is a write as far as either
// proof can tell. The proof is a member named `observability` (the ports
// struct's, taken by its key because the struct's type is declared in another
// file), a binding declared with the port's type, or a binding built by a
// file-local function that returns it.
import { type AstNode, isNode } from "../scripts/check-throws.ts";
import {
  annotationOf,
  type FileBinding,
  memberKey,
  unwrap,
  visibleBindings,
} from "./hub-event-names.ts";

/** The type the observability port is declared with: the contract that makes
 * an `event` member an emission rather than an arbitrary function's. */
const PORT_TYPE = "ObservabilityPort";

/** The name the ports struct gives its observability port — the member that
 * hands the port out wherever the hub takes the whole struct. */
const PORT_FIELD = "observability";

/** What the receiver proof reads: the file's parsed program and its source. */
export interface PortContext {
  readonly program: unknown;
  readonly source: string;
}

/**
 * Whether a call on `receiver` calls the observability port itself. Two
 * receivers prove it: the ports struct's `observability` member, and a
 * single binding of the name whose type is the port — its own annotation, or
 * the declared return type of the file-local function that builds it. A
 * receiver this cannot prove (another type, an unannotated local, a name the
 * site sees bound twice) may belong to any function, whose `event` can change
 * the event handed to it.
 */
export function isPortReceiver(
  receiver: AstNode,
  siteAncestors: readonly AstNode[],
  context: PortContext,
): boolean {
  const named = unwrap(receiver);
  if (named.type === "MemberExpression") return memberKey(named) === PORT_FIELD;
  if (named.type !== "Identifier") return false;
  const visible = visibleBindings(
    String(named.name),
    siteAncestors,
    context.program,
  );
  const binding = visible[0];
  return (
    visible.length === 1 &&
    binding !== undefined &&
    bindingIsPort(binding, context)
  );
}

/** Whether this binding declares the port: its own annotation names the
 * port's type, or the call it is initialized from returns one. */
function bindingIsPort(binding: FileBinding, context: PortContext): boolean {
  if (binding.node.type === "VariableDeclarator") {
    const declared = isNode(binding.node.id) ? binding.node.id : null;
    if (declared !== null && namesPort(annotationOf(declared, context.source)))
      return true;
    return (
      isNode(binding.node.init) &&
      callReturnsPort(unwrap(binding.node.init), binding, context)
    );
  }
  return namesPort(annotationOf(binding.node, context.source));
}

/** Whether a type's source text names the port's type. */
function namesPort(annotation: string | null): boolean {
  return (
    annotation !== null && new RegExp(`\\b${PORT_TYPE}\\b`).test(annotation)
  );
}

/**
 * Whether a call builds the port: its callee names exactly one binding the
 * declarator can see, and that binding carries a declared return type naming
 * the port.
 */
function callReturnsPort(
  init: AstNode,
  binding: FileBinding,
  context: PortContext,
): boolean {
  if (init.type !== "CallExpression") return false;
  const callee = isNode(init.callee) ? init.callee : null;
  if (callee === null || callee.type !== "Identifier") return false;
  const visible = visibleBindings(
    String(callee.name),
    binding.ancestors,
    context.program,
  );
  const factory = visible[0];
  if (visible.length !== 1 || factory === undefined) return false;
  return namesPort(returnTypeOf(factory.node, context.source));
}

/** The source text of the return type a function node declares, null when it
 * declares none. */
function returnTypeOf(node: AstNode, source: string): string | null {
  const fn =
    node.type === "VariableDeclarator" && isNode(node.init) ? node.init : node;
  const declared = fn.returnType;
  if (!isNode(declared)) return null;
  return source.slice(declared.start, declared.end);
}
