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
import { Guard } from "typebox/guard";
import { type Json, jsonForm, pascal } from "./json.ts";

// The package reads only its own directory and dependencies, so it takes its
// plain-object guard from TypeBox rather than the repository's shared one.
const { IsObjectNotArray: isPlainJson } = Guard;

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
 * Identifiers a definition's generated name may not take: a built-in the
 * generated code and its readers already mean (a definition named `record`
 * would become `Record`), or a name the generated modules declare themselves.
 */
const RESERVED = new Set([
  "Array",
  "Boolean",
  "Check",
  "Date",
  "DefinitionName",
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

/**
 * What a schema node is where it sits. A `value` describes a value and must
 * say what it admits. A `fragment` is a typeless branch of an object's
 * `oneOf` or `dependentSchemas`, constraining field combinations; its fields
 * are `refinement`s, which narrow a field the object already declares, so
 * their bounds may be partial but never leave the safe integer range.
 */
type Role = "value" | "fragment" | "refinement";

interface Walk {
  file: string;
  /** Definition names per file, for resolving references. */
  names: ReadonlyMap<string, ReadonlySet<string>>;
  problems: string[];
}

/** Keywords that say what a value schema admits. */
const TYPING = ["type", "$ref", "const", "enum", "oneOf"];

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

/** Keywords whose value is a count: a nonnegative integer. */
const COUNTS = [
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "maxProperties",
] as const;

const isCount = (value: unknown): boolean =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** What a regular expression is refused for, or undefined when it compiles. */
function regexError(source: string): string | undefined {
  try {
    new RegExp(source, "u");
    return undefined;
  } catch (error) {
    return String(error);
  }
}

const isPattern = (value: unknown): boolean =>
  typeof value === "string" && regexError(value) === undefined;

/** Each keyword whose value has a required shape, the test for it and its name. */
const SHAPES: {
  keys: readonly string[];
  ok: (value: unknown) => boolean;
  wants: string;
}[] = [
  { keys: COUNTS, ok: isCount, wants: "a nonnegative integer" },
  {
    keys: ["minimum", "maximum"],
    ok: (v) => typeof v === "number",
    wants: "a number",
  },
  { keys: ["pattern"], ok: isPattern, wants: "a regular expression" },
  {
    keys: ["uniqueItems"],
    ok: (v) => typeof v === "boolean",
    wants: "true or false",
  },
  {
    keys: ["required"],
    ok: (v) => Array.isArray(v) && v.every((k) => typeof k === "string"),
    wants: "a list of field names",
  },
  {
    keys: ["enum"],
    ok: (v) => Array.isArray(v) && v.length > 0,
    wants: "a nonempty list",
  },
  {
    keys: ["additionalProperties"],
    ok: (v) => typeof v === "boolean" || isPlainJson(v),
    wants: "false or a schema",
  },
  { keys: ["oneOf"], ok: Array.isArray, wants: "a list of schemas" },
  {
    keys: ["properties", "dependentSchemas", "dependentRequired"],
    ok: isPlainJson,
    wants: "an object",
  },
];

/** Whether each keyword of `node` carries a value of the shape the keyword requires. */
function shapeProblems(node: Json, at: string): string[] {
  return SHAPES.flatMap(({ keys, ok, wants }) =>
    keys
      .filter((key) => key in node && !ok(node[key]))
      .map((key) => `${at}/${key}: must be ${wants}`),
  );
}

/** The integer-valued numbers in a literal that a reader may not hold exactly. */
function unsafeLiteral(value: unknown): number | undefined {
  if (typeof value === "number")
    return Math.abs(value) > Number.MAX_SAFE_INTEGER ? value : undefined;
  if (Array.isArray(value))
    return value.map(unsafeLiteral).find((v) => v !== undefined);
  if (isPlainJson(value))
    return Object.values(value)
      .map(unsafeLiteral)
      .find((v) => v !== undefined);
  return undefined;
}

function literalProblems(node: Json, at: string): string[] {
  const problems: string[] = [];
  for (const key of ["const", "enum"]) {
    const bad = key in node ? unsafeLiteral(node[key]) : undefined;
    if (bad !== undefined)
      problems.push(
        `${at}/${key}: ${String(bad)} is past 2^53 and would lose precision when parsed (integer overflow)`,
      );
  }
  return problems;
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

/** A node without `type`: a value must still say what it admits. */
function untypedProblem(
  node: Json,
  at: string,
  role: Role,
): string | undefined {
  if (role !== "value") return undefined;
  if ("properties" in node)
    return `${at}: fields without type "object" are not checked as a closed object`;
  if (!TYPING.some((key) => key in node))
    return `${at}: the schema declares no type, so it admits any value`;
  return undefined;
}

function objectProblems(node: Json, at: string, walk: Walk): void {
  if ("properties" in node) propertiesProblems(node, at, walk);
  else if (typeof node.additionalProperties !== "object")
    walk.problems.push(
      `${at}: a map must declare the schema of its values, or it admits anything`,
    );
}

function arrayProblems(node: Json, at: string): string[] {
  const problems: string[] = [];
  if (typeof node.maxItems !== "number")
    problems.push(`${at}: an array must declare maxItems`);
  if (!isPlainJson(node.items))
    problems.push(`${at}: an array must declare the schema of its items`);
  return problems;
}

function typeProblems(node: Json, at: string, role: Role, walk: Walk): void {
  const type = node.type;
  if (type === undefined) {
    const problem = untypedProblem(node, at, role);
    if (problem !== undefined) walk.problems.push(problem);
    return;
  }
  if (typeof type !== "string" || !TYPES.has(type)) {
    walk.problems.push(`${at}: type ${JSON.stringify(type)} is not portable`);
    return;
  }
  const numeric = type === "integer" || type === "number";
  if (numeric && !("const" in node)) {
    const problem = boundsProblem(node, at, role === "refinement");
    if (problem !== undefined) walk.problems.push(problem);
  }
  if (type === "object") objectProblems(node, at, walk);
  if (type === "array") walk.problems.push(...arrayProblems(node, at));
}

/** The role of a child under `key`, given its parent's node and role. */
function childRole(parent: Json, role: Role, key: string): Role {
  if (key === "propertyNames") return "fragment";
  const constraint = key === "oneOf" || key === "dependentSchemas";
  if (constraint && parent.type === "object") return "fragment";
  if (role === "fragment" && key === "properties") return "refinement";
  return role === "value" ? "value" : role;
}

/** Every subschema under `node`, with the JSON path and role each has. */
function children(
  node: Json,
  at: string,
  role: Role,
  problems: string[],
): [Json, string, Role][] {
  const out: [Json, string, Role][] = [];
  const push = (value: unknown, path: string, key: string) => {
    if (isPlainJson(value)) {
      // A branch that says its own type is a value schema, not a fragment.
      const inherited = childRole(node, role, key);
      const own = inherited === "fragment" && value.type !== undefined;
      out.push([value, path, own ? "value" : inherited]);
    } else if (
      value !== undefined &&
      !(key === "additionalProperties" && typeof value === "boolean")
    )
      problems.push(`${path}: must be a schema`);
  };
  for (const key of ["items", "additionalProperties", "propertyNames"])
    push(node[key], `${at}/${key}`, key);
  for (const key of ["properties", "dependentSchemas"])
    for (const [name, value] of Object.entries(
      isPlainJson(node[key]) ? node[key] : {},
    ))
      push(value, `${at}/${key}/${name}`, key);
  const branches = Array.isArray(node.oneOf) ? node.oneOf : [];
  for (const [i, value] of branches.entries())
    push(value, `${at}/oneOf/${i}`, "oneOf");
  return out;
}

/** A fragment may only narrow fields its object declares; otherwise its bounds were waived for nothing. */
function undeclaredRefinements(
  parent: Json,
  fragment: Json,
  at: string,
): string[] {
  const declared = isPlainJson(parent.properties) ? parent.properties : {};
  const refined = isPlainJson(fragment.properties) ? fragment.properties : {};
  return Object.keys(refined)
    .filter((key) => !Object.hasOwn(declared, key))
    .map(
      (key) =>
        `${at}/properties/${key}: refines a field the object does not declare`,
    );
}

function walkSchema(node: Json, at: string, role: Role, walk: Walk): void {
  walk.problems.push(...shapeProblems(node, at), ...literalProblems(node, at));
  for (const key of Object.keys(node))
    if (!KEYWORDS.has(key))
      walk.problems.push(
        `${at}: keyword ${JSON.stringify(key)} is not portable`,
      );
  if ("$ref" in node) {
    const problem = refProblem(node.$ref, at, walk);
    if (problem !== undefined) walk.problems.push(problem);
  }
  typeProblems(node, at, role, walk);
  for (const [child, path, childRoleValue] of children(
    node,
    at,
    role,
    walk.problems,
  )) {
    if (childRoleValue === "fragment" && !path.endsWith("/propertyNames"))
      walk.problems.push(...undeclaredRefinements(node, child, path));
    walkSchema(child, path, childRoleValue, walk);
  }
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
  if (RESERVED.has(pascal(name)))
    problems.push(
      `${at}: generated name ${pascal(name)} is reserved (a built-in or a name the generated modules declare)`,
    );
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

/** Every message kind in an entry, nested ones included, against the naming rule. */
function kindProblems(value: unknown, at: string): string[] {
  if (Array.isArray(value))
    return value.flatMap((item, i) => kindProblems(item, `${at}/${i}`));
  if (!isPlainJson(value)) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    /^(?:kind|requestKind|replyKind)$/.test(key)
      ? KIND.test(String(child))
        ? []
        : [
            `${at}/${key}: kind ${JSON.stringify(child)} is not dot-separated lowercase words`,
          ]
      : kindProblems(child, `${at}/${key}`),
  );
}

/** A kind needs its schema reference, and agrees with the kind the definition fixes. */
function kindPairProblems(
  at: string,
  kindKey: string,
  refKey: string,
  entry: Json,
  kindOf: (ref: string) => unknown,
): string[] {
  const kind = entry[kindKey];
  const ref = entry[refKey];
  if (kind === undefined) return [];
  const problems: string[] = [];
  if (ref === undefined) problems.push(`${at}: ${kindKey} has no ${refKey}`);
  const wire = typeof ref === "string" ? kindOf(ref) : undefined;
  if (wire !== undefined && wire !== kind)
    problems.push(
      `${at}: ${kindKey} ${JSON.stringify(kind)} differs from the kind ${JSON.stringify(wire)} that ${String(ref)} fixes`,
    );
  return problems;
}

/** Every kind-and-schema reference pair in one list field. */
function kindRefProblems(
  field: string,
  items: unknown,
  at: string,
  kindOf: (ref: string) => unknown,
): string[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item, i) =>
    isPlainJson(item)
      ? kindPairProblems(
          `${at}/${field}/${i}`,
          "kind",
          "schemaRef",
          item,
          kindOf,
        )
      : [],
  );
}

/** A message kind needs its schema reference, and agrees with the kind the definition fixes. */
function messageProblems(
  entry: Json,
  at: string,
  kindOf: (ref: string) => unknown,
): string[] {
  const problems: string[] = [
    ...kindPairProblems(at, "requestKind", "requestSchemaRef", entry, kindOf),
    ...kindPairProblems(at, "replyKind", "replySchemaRef", entry, kindOf),
    ...kindRefProblems("alternateReplies", entry.alternateReplies, at, kindOf),
    ...kindRefProblems("feedEvents", entry.feedEvents, at, kindOf),
  ];
  const subs = Array.isArray(entry.subOperations) ? entry.subOperations : [];
  subs.forEach((sub, i) => {
    if (isPlainJson(sub))
      problems.push(
        ...messageProblems(sub, `${at}/subOperations/${i}`, kindOf),
      );
  });
  return problems;
}

function registryProblems(
  registry: Registry,
  names: ReadonlyMap<string, ReadonlySet<string>>,
  kindOf: (ref: string) => unknown,
): string[] {
  const problems: string[] = [];
  if (!Number.isSafeInteger(registry.version) || registry.version < 1)
    problems.push(
      `registry.json#/version: ${String(registry.version)} is not a positive integer`,
    );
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
    problems.push(...kindProblems(entry, at));
    problems.push(...messageProblems(entry, at, kindOf));
    refs(entry, at);
  });
  const frames = new Set<string>();
  registry.sharedFrames.forEach((entry, i) => {
    const at = `registry.json#/sharedFrames/${i}`;
    if (!frame.Check(entry)) problems.push(`${at}: frame is out of shape`);
    if (frames.has(entry.name))
      problems.push(`${at}: frame ${entry.name} is listed twice`);
    frames.add(entry.name);
    problems.push(...kindProblems(entry, at));
    problems.push(
      ...kindPairProblems(
        at,
        "kind",
        "schemaRef",
        entry as unknown as Json,
        kindOf,
      ),
    );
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
        walkSchema(form, at, "value", { file: doc.file, names, problems });
    }
  // The kind a definition fixes for its own `kind` field, if it fixes one.
  const kindOf = (ref: string): unknown => {
    const match = REF.exec(ref);
    const doc = documents.find((d) => d.file === match?.[1]);
    const definition = doc?.definitions[match?.[2] ?? ""] as Json | undefined;
    const kind = (definition?.properties as Json | undefined)?.kind as
      | Json
      | undefined;
    return kind?.const;
  };
  return [...problems, ...registryProblems(registry, names, kindOf)];
}
