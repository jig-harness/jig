// Scope: one Markdown chapter per schema document, written from the emitted
// schemas and the registry: the operations whose messages the document
// holds, then each definition with its fields, presence and bounds. The
// chapters carry no prose of their own beyond what the values imply.
import type { Registry } from "../../src/contract/index.ts";
import type { Json } from "./json.ts";
import type { CompiledDocument } from "./validators.ts";

const REF = /^(?:([a-z]+)\.schema\.json)?#\/\$defs\/([A-Za-z0-9]+)$/;

/** A table cell: pipes escaped, nothing on a second line. */
const cell = (text: string): string =>
  text.replaceAll("|", "\\|").replaceAll("\n", " ");
const code = (text: string): string => `\`${text}\``;

function link(ref: string, here: string): string {
  const match = REF.exec(ref);
  if (match === null) return code(ref);
  const [, base, name] = match as unknown as [
    string,
    string | undefined,
    string,
  ];
  const page = base === undefined || base === here ? "" : `${base}.md`;
  return `[${code(name)}](${page}#${name.toLowerCase()})`;
}

function bounds(node: Json, low: string, high: string, unit: string): string {
  const min = node[low];
  const max = node[high];
  if (min === undefined && max === undefined) return "";
  return ` (${min ?? 0}..${max ?? "∞"}${unit})`;
}

function scalar(node: Json): string | undefined {
  switch (node.type) {
    case "string": {
      const pattern =
        typeof node.pattern === "string"
          ? `, pattern ${code(node.pattern)}`
          : "";
      return `string${bounds(node, "minLength", "maxLength", " characters")}${pattern}`;
    }
    case "integer":
    case "number":
      return `${node.type}${bounds(node, "minimum", "maximum", "")}`;
    case "boolean":
    case "null":
      return node.type;
    default:
      return undefined;
  }
}

const listOf = (node: Json, items: string): string =>
  `list of ${items}${bounds(node, "minItems", "maxItems", " items")}${node.uniqueItems === true ? ", unique" : ""}`;

/** A one-line description of a schema node. */
function describe(node: Json, here: string): string {
  if (typeof node.$ref === "string") return link(node.$ref, here);
  if ("const" in node) return code(JSON.stringify(node.const));
  if (Array.isArray(node.enum))
    return `one of ${node.enum.map((v) => code(JSON.stringify(v))).join(", ")}`;
  if (node.type === undefined && Array.isArray(node.oneOf))
    return `exactly one of: ${(node.oneOf as Json[]).map((b) => describe(b, here)).join("; ")}`;
  const text = scalar(node);
  if (text !== undefined) return text;
  if (node.type === "array")
    return listOf(node, describe(node.items as Json, here));
  if (node.type === "object" && !("properties" in node)) {
    const names = node.propertyNames as Json | undefined;
    const keys =
      names?.pattern === undefined
        ? ""
        : `, keys ${code(String(names.pattern))}`;
    return `map of ${describe(node.additionalProperties as Json, here)} (at most ${String(node.maxProperties ?? "∞")} keys${keys}; keys pass through unchanged)`;
  }
  if (node.type === "object") return "closed object";
  return "any";
}

/** Whether a node admits JSON null, following references. */
function nullable(node: Json, definitions: ReadonlyMap<string, Json>): boolean {
  if (node.type === "null" || node.const === null) return true;
  if (typeof node.$ref === "string") {
    const target = definitions.get(REF.exec(node.$ref)?.[2] ?? "");
    return target !== undefined && nullable(target, definitions);
  }
  return (
    Array.isArray(node.oneOf) &&
    (node.oneOf as Json[]).some((b) => nullable(b, definitions))
  );
}

function presence(required: boolean, canBeNull: boolean): string {
  if (required)
    return canBeNull ? "required; null = confirmed absent" : "required";
  return canBeNull
    ? "optional; omitted = not observed, null = confirmed absent"
    : "optional; null refused";
}

const inlineObject = (node: Json): boolean =>
  node.type === "object" && "properties" in node;

/** The inline object branches of a union that has no type of its own. */
function inlineBranches(node: Json): Json[] {
  if (node.type !== undefined || !Array.isArray(node.oneOf)) return [];
  return (node.oneOf as Json[]).filter(inlineObject);
}

/** Rows for an object's fields, nested inline objects flattened as `a.b` and `a[].b`. */
function fieldRows(
  node: Json,
  prefix: string,
  here: string,
  definitions: ReadonlyMap<string, Json>,
): string[] {
  const required = new Set((node.required as string[]) ?? []);
  const rows: string[] = [];
  for (const [key, value] of Object.entries(
    node.properties as Record<string, Json>,
  )) {
    const path = `${prefix}${key}`;
    const items = value.items as Json | undefined;
    const nested = inlineObject(value)
      ? { node: value, prefix: `${path}.`, text: "closed object" }
      : value.type === "array" && items !== undefined && inlineObject(items)
        ? {
            node: items,
            prefix: `${path}[].`,
            text: listOf(value, "closed objects"),
          }
        : undefined;
    rows.push(
      `| ${code(path)} | ${cell(nested?.text ?? describe(value, here))} | ${presence(required.has(key), nullable(value, definitions))} |`,
    );
    if (nested !== undefined)
      rows.push(...fieldRows(nested.node, nested.prefix, here, definitions));
    rows.push(...branchRows(value, `${path}.`, here, definitions));
  }
  return rows;
}

/** Rows for each inline object branch of a union, its fields prefixed by the branch. */
function branchRows(
  node: Json,
  prefix: string,
  here: string,
  definitions: ReadonlyMap<string, Json>,
): string[] {
  return inlineBranches(node).flatMap((branch, i) =>
    fieldRows(
      branch,
      `${prefix.replace(/[.]$/, "")}<branch ${i + 1}>.`,
      here,
      definitions,
    ),
  );
}

/** What a fragment of a constraint adds: the fields it requires and the types it narrows. */
function fragmentText(fragment: Json, prefix: string, here: string): string {
  const needs = ((fragment.required as string[]) ?? []).map((n) =>
    code(prefix + n),
  );
  const narrows = Object.entries(
    (fragment.properties as Record<string, Json> | undefined) ?? {},
  ).map(([n, v]) => `${code(prefix + n)}: ${describe(v, here)}`);
  const parts = [
    needs.length > 0 ? `requires ${needs.join(", ")}` : "",
    narrows.length > 0 ? `narrows ${narrows.join("; ")}` : "",
  ].filter((part) => part !== "");
  return parts.length === 0 ? "no further fields" : parts.join("; ");
}

/** The constraints this node itself puts on its fields, before its children's. */
function ownConstraintLines(
  node: Json,
  prefix: string,
  here: string,
): string[] {
  const lines: string[] = [];
  const at = prefix === "" ? "" : ` in ${code(prefix.replace(/[.]$/, ""))}`;
  if (Array.isArray(node.oneOf) && node.type === "object") {
    lines.push(
      "",
      `Exactly one of ${node.oneOf.length} field combinations holds${at}:`,
      "",
    );
    for (const [i, branch] of (node.oneOf as Json[]).entries())
      lines.push(`${i + 1}. ${fragmentText(branch, prefix, here)}`);
  }
  for (const [key, needs] of Object.entries(
    (node.dependentRequired as Record<string, string[]>) ?? {},
  ))
    lines.push(
      "",
      `With ${code(prefix + key)} present, ${needs.map((n) => code(prefix + n)).join(", ")} must be too.`,
    );
  for (const [key, fragment] of Object.entries(
    (node.dependentSchemas as Record<string, Json>) ?? {},
  ))
    lines.push(
      "",
      `With ${code(prefix + key)} present: ${fragmentText(fragment, prefix, here)}.`,
    );
  return lines;
}

function constraintLines(node: Json, prefix: string, here: string): string[] {
  const lines = ownConstraintLines(node, prefix, here);
  for (const [key, value] of Object.entries(
    node.properties as Record<string, Json>,
  )) {
    const items = value.items as Json | undefined;
    if (inlineObject(value))
      lines.push(...constraintLines(value, `${prefix}${key}.`, here));
    else if (items !== undefined && inlineObject(items))
      lines.push(...constraintLines(items, `${prefix}${key}[].`, here));
    for (const [i, branch] of inlineBranches(value).entries())
      lines.push(
        ...constraintLines(branch, `${prefix}${key}<branch ${i + 1}>.`, here),
      );
  }
  return lines;
}

function objectSection(
  node: Json,
  here: string,
  definitions: ReadonlyMap<string, Json>,
): string[] {
  return [
    "",
    "Closed objects: any key not listed is refused.",
    "",
    "| Field | Value | Presence |",
    "| --- | --- | --- |",
    ...fieldRows(node, "", here, definitions),
    ...constraintLines(node, "", here),
  ];
}

type Operation = Registry["operations"][number];

/** Every schema reference an operation names, the role it plays and the kind it carries. */
function messages(op: Operation): { role: string; ref: string }[] {
  const out: { role: string; ref: string }[] = [];
  const add = (role: string, ref: string | undefined) => {
    if (ref !== undefined) out.push({ role, ref });
  };
  add("request", op.requestSchemaRef);
  add("reply", op.replySchemaRef);
  for (const alt of op.alternateReplies ?? [])
    add(`alternate reply ${code(alt.kind)}`, alt.schemaRef);
  for (const event of op.feedEvents ?? [])
    add(`feed event ${code(event.kind)}`, event.schemaRef);
  for (const sub of op.subOperations ?? []) {
    add(`${code(sub.route)} request`, sub.requestSchemaRef);
    add(`${code(sub.route)} reply`, sub.replySchemaRef);
  }
  return out;
}

function operationRows(registry: Registry, here: string): string[] {
  const holds = (ref: string) => ref.startsWith(`${here}.schema.json#`);
  return registry.operations
    .filter((op) => messages(op).some((m) => holds(m.ref)))
    .map((op) => {
      const request =
        op.requestSchemaRef === undefined
          ? "—"
          : link(op.requestSchemaRef, here);
      const reply =
        op.replySchemaRef === undefined ? "—" : link(op.replySchemaRef, here);
      const others = messages(op)
        .filter(
          (m) => m.ref !== op.requestSchemaRef && m.ref !== op.replySchemaRef,
        )
        .map((m) => `${m.role}: ${link(m.ref, here)}`)
        .join("; ");
      return `| ${op.opId} | ${code(op.kind)} | ${cell(op.route)} | ${op.audience} | ${op.direction} | ${op.idempotencyClass} | ${request} | ${reply} | ${cell(others || "—")} |`;
    });
}

/** The shared frames whose schema this document holds. */
function frameRows(registry: Registry, here: string): string[] {
  return registry.sharedFrames
    .filter((frame) => frame.schemaRef.startsWith(`${here}.schema.json#`))
    .map(
      (frame) =>
        `| ${cell(frame.name)} | ${frame.audience} | ${frame.kind === undefined ? "—" : code(frame.kind)} | ${link(frame.schemaRef, here)} |`,
    );
}

/** The chapter of one document. */
export function chapter(
  doc: CompiledDocument,
  title: string,
  id: string,
  registry: Registry,
  definitions: ReadonlyMap<string, Json>,
): string {
  const here = doc.file.replace(".schema.json", "");
  const lines = [
    "<!-- Generated by packages/protocol/scripts/generate.ts from src/contract. Do not edit. -->",
    "",
    `# ${title}`,
    "",
    `Schema ${code(id)}, Draft 2020-12. Provisional: published with the product that exposes it.`,
  ];
  const rows = operationRows(registry, here);
  if (rows.length > 0)
    lines.push(
      "",
      "## Operations",
      "",
      "| Operation | Kind | Route | Audience | Direction | Retry class | Request | Reply | Other messages |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...rows,
    );
  const frames = frameRows(registry, here);
  if (frames.length > 0)
    lines.push(
      "",
      "## Shared frames",
      "",
      "| Frame | Audience | Kind | Schema |",
      "| --- | --- | --- | --- |",
      ...frames,
    );
  lines.push("", "## Definitions");
  for (const [name, schema] of Object.entries(doc.definitions)) {
    lines.push("", `### ${name}`, "", describe(schema, here));
    if (inlineObject(schema))
      lines.push(...objectSection(schema, here, definitions));
    for (const [i, branch] of inlineBranches(schema).entries())
      lines.push(
        "",
        `Branch ${i + 1}:`,
        ...objectSection(branch, here, definitions),
      );
  }
  return `${lines.join("\n")}\n`;
}
