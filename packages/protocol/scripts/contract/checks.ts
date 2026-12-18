// Scope: what the generator refuses before it writes anything: a contract
// outside the portable subset, a name that collides with another in the same
// scope, an object that admits unknown keys, an integer without safe bounds,
// a reference that resolves nowhere, and a registry entry out of shape. Each
// problem names its document and JSON path, so the failure is actionable.
import { Compile } from "typebox/compile";
import type { ContractDocument, Registry } from "../../src/contract/index.ts";
import {
  OperationEntrySchema,
  SharedFrameSchema,
} from "../../src/contract/registry/entry.ts";
import { type Json, jsonForm, pascal } from "./json.ts";

/** The keywords the portable subset uses; anything else is refused. */
const KEYWORDS = new Set([
  "$ref",
  "type",
  "properties",
  "additionalProperties",
  "required",
  "const",
  "enum",
  "oneOf",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "maxProperties",
  "propertyNames",
  "dependentRequired",
  "dependentSchemas",
]);
const TYPES = new Set([
  "string",
  "integer",
  "number",
  "boolean",
  "null",
  "object",
  "array",
]);
/** Definition and field names: lower camel case, letters and digits. */
const NAME = /^[a-z][A-Za-z0-9]*$/;
const FILE = /^[a-z]+\.schema\.json$/;
const REF = /^(?:([a-z]+\.schema\.json))?#\/\$defs\/([A-Za-z0-9]+)$/;
const KIND = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
/**
 * Identifiers the generated types would shadow: a definition named `record`
 * becomes `Record`, which the generated code and its readers already mean.
 */
const SHADOWED = new Set([
  "Array",
  "Boolean",
  "Date",
  "Error",
  "Map",
  "Number",
  "Object",
  "Omit",
  "Partial",
  "Pick",
  "Promise",
  "Readonly",
  "Record",
  "Required",
  "Set",
  "String",
]);

/** Names that collide once case, underscores and hyphens are ignored. */
const folded = (name: string): string =>
  name.toLowerCase().replaceAll(/[_-]/g, "");

interface Walk {
  file: string;
  /**
   * Inside a constraint fragment (a typeless branch of an object's `oneOf` or
   * `dependentSchemas`), which narrows a field the object already bounds: its
   * bounds may be partial, but never leave the safe integer range.
   */
  refining?: boolean;
  /** Definition names per file, for resolving references. */
  names: ReadonlyMap<string, ReadonlySet<string>>;
  problems: string[];
}

function refProblem(ref: unknown, at: string, walk: Walk): string | undefined {
  const match = typeof ref === "string" ? REF.exec(ref) : null;
  if (match === null)
    return `${at}: $ref ${JSON.stringify(ref)} is not <file>#/$defs/<name>`;
  const file = match[1] ?? walk.file;
  const name = match[2] as string;
  if (walk.names.get(file)?.has(name) !== true)
    return `${at}: $ref ${JSON.stringify(ref)} resolves to no definition`;
  return undefined;
}

const unsafe = (bound: unknown, integer: boolean): boolean =>
  typeof bound === "number" &&
  (Math.abs(bound) > Number.MAX_SAFE_INTEGER ||
    (integer && !Number.isSafeInteger(bound)));

function boundsProblem(
  node: Json,
  at: string,
  refining: boolean,
): string | undefined {
  const { minimum, maximum } = node as { minimum?: unknown; maximum?: unknown };
  const integer = node.type === "integer";
  if (unsafe(minimum, integer) || unsafe(maximum, integer))
    return `${at}: bounds ${String(minimum)}..${String(maximum)} leave the safe integer range (integer overflow)`;
  if (!refining && (typeof minimum !== "number" || typeof maximum !== "number"))
    return `${at}: ${String(node.type)} declares no minimum and maximum, so a value past 2^53 would lose precision when parsed (integer overflow)`;
  return undefined;
}

function propertiesProblems(node: Json, at: string, walk: Walk): void {
  const properties = node.properties as Record<string, Json>;
  const seen = new Map<string, string>();
  for (const key of Object.keys(properties)) {
    if (!NAME.test(key))
      walk.problems.push(
        `${at}/properties: field ${JSON.stringify(key)} is not lower camel case`,
      );
    const twin = seen.get(folded(key));
    if (twin !== undefined)
      walk.problems.push(
        `${at}/properties: fields ${JSON.stringify(twin)} and ${JSON.stringify(key)} collide`,
      );
    seen.set(folded(key), key);
  }
  for (const key of (node.required as string[] | undefined) ?? [])
    if (!Object.hasOwn(properties, key))
      walk.problems.push(
        `${at}/required: ${JSON.stringify(key)} names no property`,
      );
  if (node.additionalProperties !== false)
    walk.problems.push(
      `${at}: an object with fields must set additionalProperties: false, or it admits unknown keys`,
    );
}

function typeProblems(node: Json, at: string, walk: Walk): void {
  const type = node.type;
  if (type === undefined) return;
  if (typeof type !== "string" || !TYPES.has(type)) {
    walk.problems.push(`${at}: type ${JSON.stringify(type)} is not portable`);
    return;
  }
  if ((type === "integer" || type === "number") && !("const" in node)) {
    const problem = boundsProblem(node, at, walk.refining === true);
    if (problem !== undefined) walk.problems.push(problem);
  }
  if (type === "object" && "properties" in node)
    propertiesProblems(node, at, walk);
  else if (type === "object" && typeof node.additionalProperties !== "object")
    walk.problems.push(
      `${at}: a map must declare the schema of its values, or it admits anything`,
    );
  if (type === "array" && typeof node.maxItems !== "number")
    walk.problems.push(`${at}: an array must declare maxItems`);
}

/** Every subschema under `node`, with the JSON path each sits at. */
function children(node: Json, at: string): [Json, string][] {
  const out: [Json, string][] = [];
  const push = (value: unknown, path: string) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      out.push([value as Json, path]);
  };
  for (const key of ["items", "additionalProperties"])
    push(node[key], `${at}/${key}`);
  for (const key of ["properties", "dependentSchemas"])
    for (const [name, value] of Object.entries((node[key] as Json) ?? {}))
      push(value, `${at}/${key}/${name}`);
  for (const [i, value] of ((node.oneOf as unknown[]) ?? []).entries())
    push(value, `${at}/oneOf/${i}`);
  return out;
}

function walkSchema(node: Json, at: string, walk: Walk): void {
  for (const key of Object.keys(node))
    if (!KEYWORDS.has(key))
      walk.problems.push(
        `${at}: keyword ${JSON.stringify(key)} is not portable`,
      );
  if ("$ref" in node) {
    const problem = refProblem(node.$ref, at, walk);
    if (problem !== undefined) walk.problems.push(problem);
  }
  typeProblems(node, at, walk);
  const fragment = node.type === undefined && "properties" in node;
  const inner = fragment ? { ...walk, refining: true } : walk;
  for (const [child, path] of children(node, at))
    walkSchema(child, path, inner);
}

function fileProblems(documents: readonly ContractDocument[]): string[] {
  const problems: string[] = [];
  const files = new Set<string>();
  for (const doc of documents) {
    if (!FILE.test(doc.file))
      problems.push(`${doc.file}: file name is not <word>.schema.json`);
    if (files.has(doc.file)) problems.push(`${doc.file}: listed twice`);
    files.add(doc.file);
  }
  return problems;
}

/** One definition's name against the rules and the names already seen. */
function definitionNameProblems(
  name: string,
  at: string,
  owners: Map<string, string>,
): string[] {
  const problems: string[] = [];
  if (!NAME.test(name))
    problems.push(`${at}: definition name is not lower camel case`);
  if (SHADOWED.has(pascal(name)))
    problems.push(`${at}: generated name ${pascal(name)} shadows a built-in`);
  const other = owners.get(folded(name));
  if (other !== undefined)
    problems.push(
      `${at}: definition name collides with ${other} (generated name ${pascal(name)})`,
    );
  owners.set(folded(name), at);
  return problems;
}

function nameProblems(documents: readonly ContractDocument[]): string[] {
  const problems = fileProblems(documents);
  const owners = new Map<string, string>();
  for (const doc of documents)
    for (const name of Object.keys(doc.definitions))
      problems.push(
        ...definitionNameProblems(name, `${doc.file}#/$defs/${name}`, owners),
      );
  return problems;
}

function registryProblems(
  registry: Registry,
  names: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const problems: string[] = [];
  const operation = Compile(OperationEntrySchema);
  const frame = Compile(SharedFrameSchema);
  const walk: Walk = { file: "registry.json", names, problems };
  const refs = (value: unknown, at: string) => {
    for (const [key, child] of Object.entries(value as Json)) {
      if (key.endsWith("chemaRef")) {
        const problem = refProblem(child, `${at}/${key}`, walk);
        if (problem !== undefined) problems.push(problem);
      } else if (typeof child === "object" && child !== null)
        refs(child, `${at}/${key}`);
    }
  };
  const ids = new Set<string>();
  registry.operations.forEach((entry, i) => {
    const at = `registry.json#/operations/${i}`;
    if (!operation.Check(entry))
      problems.push(`${at}: entry is out of the registry's shape`);
    if (ids.has(entry.opId))
      problems.push(`${at}: operation ${entry.opId} is registered twice`);
    ids.add(entry.opId);
    for (const kind of [entry.kind, entry.requestKind, entry.replyKind])
      if (kind !== undefined && !KIND.test(kind))
        problems.push(
          `${at}: kind ${JSON.stringify(kind)} is not dot-separated lowercase words`,
        );
    refs(entry, at);
  });
  const frames = new Set<string>();
  registry.sharedFrames.forEach((entry, i) => {
    const at = `registry.json#/sharedFrames/${i}`;
    if (!frame.Check(entry)) problems.push(`${at}: frame is out of shape`);
    if (frames.has(entry.name))
      problems.push(`${at}: frame ${entry.name} is listed twice`);
    frames.add(entry.name);
    refs(entry, at);
  });
  return problems;
}

/** Every reason the contract cannot be generated; empty when it can. */
export function contractProblems(
  documents: readonly ContractDocument[],
  registry: Registry,
): string[] {
  const problems = nameProblems(documents);
  const names = new Map(
    documents.map((doc) => [doc.file, new Set(Object.keys(doc.definitions))]),
  );
  for (const doc of documents)
    for (const [name, schema] of Object.entries(doc.definitions)) {
      const at = `${doc.file}#/$defs/${name}`;
      const form = jsonForm(schema, at, problems);
      if (form !== undefined)
        walkSchema(form, at, { file: doc.file, names, problems });
    }
  return [...problems, ...registryProblems(registry, names)];
}
