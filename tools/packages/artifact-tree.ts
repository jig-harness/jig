// Scope: reading a built file's syntax tree.
import { analyze } from "eslint-scope";
import { parseSync } from "oxc-parser";

export type AstNode = { type: string; [key: string]: unknown };

export function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

/** A file's program as the parser read it. Reading a bundle takes seconds, so
 * the checks of one share it. */
export interface ReadProgram {
  readonly program: AstNode;
  readonly errors: string[];
  /** The scopes of the program as it is written, when they are known. */
  readonly scopes?: Scopes;
}

/** Reads a file's program; without a source type, the parser tells it from the
 * file's name and text. */
export function readProgram(
  file: string,
  text: string,
  sourceType?: "module" | "commonjs",
): ReadProgram {
  const parsed = parseSync(file, text, {
    range: true,
    ...(sourceType && { sourceType }),
  });
  const errors = parsed.errors.map((error) => error.message);
  return isNode(parsed.program)
    ? { program: parsed.program, errors }
    : {
        program: { type: "Program", body: [] },
        errors: [...errors, "the parser gave no program"],
      };
}

type Program = Parameters<typeof analyze>[0];
export type Scopes = ReturnType<typeof scopesOf>;

/** The scopes of a program as it is written. */
export const scopesOf = (program: AstNode) =>
  analyze(program as unknown as Program, {
    ecmaVersion: 2026,
    sourceType: program.sourceType === "module" ? "module" : "script",
  }).scopes;

/** The scopes of a script as CommonJS runs it, which is inside a function. */
export const commonJsScopes = (program: AstNode): Scopes =>
  analyze(program as unknown as Program, {
    ecmaVersion: 2026,
    sourceType: "script",
    nodejsScope: true,
  }).scopes;

/** Visits a node and all below it. A bundle has millions, so the walk makes no
 * list of a node's children on its way. */
export function walkAst(
  node: AstNode,
  visit: (node: AstNode, parent: AstNode | undefined) => void,
  parent?: AstNode,
): void {
  visit(node, parent);
  for (const key in node) {
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walkAst(item, visit, node);
    } else if (isNode(value)) walkAst(value, visit, node);
  }
}

/** The name a member expression reads: `x.name` or `x["name"]`. */
export function propertyName(member: AstNode): string | undefined {
  if (member.type !== "MemberExpression") return undefined;
  const property = member.property;
  if (!isNode(property)) return undefined;
  if (property.type === "Identifier" && typeof property.name === "string")
    return property.name;
  if (property.type === "Literal" && typeof property.value === "string")
    return property.value;
  return undefined;
}

export function literalValue(node: unknown): string | undefined {
  return isNode(node) &&
    node.type === "Literal" &&
    typeof node.value === "string"
    ? node.value
    : undefined;
}
