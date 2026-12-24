// Scope: reading a built file's syntax tree, and the programs that it holds as
// text for its worker threads.
import { parseSync } from "oxc-parser";
import { isRecord } from "../../lib/record.ts";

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

export const workerMessage = (file: string): string =>
  `${file} starts a worker from something else than the text of its program, which the install test cannot check`;

/** The programs that a file starts as workers. Each must stand in it as text. */
export function workerPrograms(
  file: string,
  text: string,
): (string | undefined)[] {
  const { program } = parseSync(file, text);
  const programs: (string | undefined)[] = [];
  if (isNode(program))
    walkAst(program, ({ type, callee, arguments: given }) => {
      // The bundler numbers a name that it needs twice.
      if (
        type !== "NewExpression" ||
        !isNode(callee) ||
        !/^Worker\d*$/.test(String(callee.name ?? propertyName(callee)))
      )
        return;
      const [source, options] = Array.isArray(given) ? given : [];
      programs.push(isTextProgram(options) ? textOf(source) : undefined);
    });
  return programs;
}

/** Whether a worker's options say that its source is the program itself. */
const isTextProgram = (options: unknown): boolean =>
  isNode(options) &&
  Array.isArray(options.properties) &&
  options.properties.some(
    (option: unknown) =>
      isNode(option) &&
      isNode(option.key) &&
      option.key.name === "eval" &&
      isNode(option.value) &&
      option.value.value === true,
  );

/** A string, or a template without a value in it. */
function textOf(node: unknown): string | undefined {
  if (!isNode(node) || node.type !== "TemplateLiteral")
    return literalValue(node);
  const { quasis } = node;
  const [only, ...more] = Array.isArray(quasis) ? quasis : [];
  const value: unknown = isNode(only) && !more.length ? only.value : undefined;
  return isRecord(value) && typeof value.cooked === "string"
    ? value.cooked
    : undefined;
}
