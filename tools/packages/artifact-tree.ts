// Scope: reading a built file's syntax tree.

export type AstNode = { type: string; [key: string]: unknown };

export function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

function childNodes(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) out.push(item);
    } else if (isNode(value)) out.push(value);
  }
  return out;
}

export function walkAst(
  node: AstNode,
  visit: (node: AstNode, parent: AstNode | undefined) => void,
  parent?: AstNode,
): void {
  visit(node, parent);
  for (const child of childNodes(node)) walkAst(child, visit, node);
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
