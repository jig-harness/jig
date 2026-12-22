import { isRecord } from "../../../lib/record.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import { matcher, typeOf } from "./judge.ts";

type Schema = Record<string, unknown>;
type SchemaLookup = (ref: string) => Location | undefined;
type Path = readonly (string | number)[];

const STRING_PATTERN =
  /^\^\[((?:[\w.-]|\\d|\\-)+)\](?:(\+)|\{(\d+)(?:,(\d+))?\})?\$$/u;

interface StringDomain {
  characters: string[];
  min: number;
  max: number;
}

const ASCII = Array.from({ length: 128 }, (_, code) =>
  String.fromCharCode(code),
);

function matchingCharacters(source: string): string[] | undefined {
  try {
    const character = new RegExp(`^[${source}]$`, "u");
    // Include punctuation in ASCII ranges, even when it isn't an endpoint.
    return ASCII.filter((c) => character.test(c));
  } catch (error) {
    swallow(error, "The character class could not be compiled");
    return undefined;
  }
}

function supportedBounds(min: number, max: number): boolean {
  return (
    Number.isSafeInteger(min) &&
    Number.isSafeInteger(max) &&
    min <= max &&
    min <= 4096
  );
}

/** The complete domain of an anchored repetition of a supported ASCII class. */
function stringDomain(pattern: string): StringDomain | undefined {
  const shape = STRING_PATTERN.exec(pattern);
  if (!shape?.[1]) return undefined;
  const [, source, plus, lower, upper] = shape;
  const min = Number(lower ?? 1);
  const max = Number(upper ?? lower ?? 1);
  if (!supportedBounds(min, max)) return undefined;
  const characters = matchingCharacters(source);
  return characters === undefined
    ? undefined
    : { characters, min, max: plus ? Infinity : max };
}

function only(schema: Schema, keywords: readonly string[]): boolean {
  return Object.keys(schema).every((key) => keywords.includes(key));
}

function permitsType(expected: string, schemaType: unknown): boolean {
  if (Array.isArray(schemaType))
    return schemaType.some((type) => permitsType(expected, type));
  return (
    schemaType === undefined ||
    schemaType === expected ||
    (expected === "integer" && schemaType === "number")
  );
}

function fitsPattern(domain: StringDomain, pattern: unknown): boolean {
  if (pattern === undefined) return true;
  if (typeof pattern !== "string") return false;
  const allowed = stringDomain(pattern);
  return (
    allowed !== undefined &&
    domain.min >= allowed.min &&
    domain.max <= allowed.max &&
    domain.characters.every((c) => allowed.characters.includes(c))
  );
}

function stringFits(domain: StringDomain, schema: Schema): boolean {
  if (!only(schema, ["type", "pattern", "minLength", "maxLength"]))
    return false;
  const min = typeof schema.minLength === "number" ? schema.minLength : 0;
  const max =
    typeof schema.maxLength === "number" ? schema.maxLength : Infinity;
  return (
    domain.min >= min &&
    domain.max <= max &&
    fitsPattern(domain, schema.pattern)
  );
}

const TYPE_WITNESSES: Record<string, unknown> = {
  string: "",
  integer: 0,
  boolean: false,
  null: null,
  object: {},
  array: [],
};

interface Location {
  schema: Schema;
  ref: string;
}

function dereference(
  location: Location,
  lookup: SchemaLookup,
): Location | undefined {
  let current = location;
  const seen = new Set<string>();
  while (typeof current.schema.$ref === "string") {
    if (!only(current.schema, ["$ref"])) return undefined;
    const ref = new URL(current.schema.$ref, current.ref).href;
    if (seen.has(ref)) return undefined;
    seen.add(ref);
    const target = lookup(ref);
    if (target === undefined) return undefined;
    current = target;
  }
  return current;
}

function incompatibleConstant(expected: unknown, property: unknown): boolean {
  return (
    expected !== undefined &&
    (expected === null || typeof expected !== "object") &&
    isRecord(property) &&
    "const" in property &&
    expected !== property.const
  );
}

function canApply(schema: Schema, expected: unknown, type: string): boolean {
  if (!permitsType(type, schema.type)) return false;
  const properties = schema.properties;
  if (!isRecord(expected) || matcher(expected) || !isRecord(properties))
    return true;
  return !Object.entries(properties).some(
    ([key, property]) =>
      Object.hasOwn(expected, key) &&
      incompatibleConstant(expected[key], property),
  );
}

/** A union can be narrowed only when fixed values or types rule out all other branches. */
function narrow(
  location: Location,
  expected: unknown,
  type: string,
  lookup: SchemaLookup,
): Location | undefined {
  const resolved = dereference(location, lookup);
  if (resolved === undefined) return undefined;
  const { schema, ref } = resolved;
  if (!Array.isArray(schema.oneOf)) return resolved;
  if (!only(schema, ["oneOf"]) || !schema.oneOf.every(isRecord))
    return undefined;
  const candidates = schema.oneOf.map((branch) =>
    dereference({ schema: branch, ref }, lookup),
  );
  const possible = candidates.filter(
    (candidate) =>
      candidate === undefined || canApply(candidate.schema, expected, type),
  );
  return possible.length === 1 ? possible[0] : undefined;
}

function childSchema(schema: Schema, key: string | number): Schema | undefined {
  if (typeof key === "number") {
    if (!only(schema, ["type", "items", "minItems", "maxItems"]))
      return undefined;
    return isRecord(schema.items) ? schema.items : undefined;
  }
  if (
    !only(schema, [
      "type",
      "properties",
      "required",
      "additionalProperties",
      "minProperties",
      "maxProperties",
    ])
  )
    return undefined;
  const property = isRecord(schema.properties)
    ? schema.properties[key]
    : undefined;
  return isRecord(property) ? property : undefined;
}

function schemaForMatcher(
  location: Location,
  expected: unknown,
  path: Path,
  type: string,
  lookup: SchemaLookup,
): Schema | undefined {
  const [key, ...rest] = path;
  const selected = narrow(
    location,
    expected,
    key === undefined ? type : typeOf(expected),
    lookup,
  );
  if (selected === undefined || key === undefined) return selected?.schema;
  const schema = childSchema(selected.schema, key);
  if (schema === undefined || typeof expected !== "object" || expected === null)
    return undefined;
  const child = (expected as Record<string | number, unknown>)[key];
  return schemaForMatcher(
    { schema, ref: selected.ref },
    child,
    rest,
    type,
    lookup,
  );
}

function patternWitness(
  domain: StringDomain,
  pattern: string,
): string | undefined {
  const first = domain.characters[0];
  const value = first?.repeat(domain.min) ?? "";
  return new RegExp(pattern, "u").test(value) ? value : undefined;
}

function stringMatcher(
  pattern: string,
  schema: Schema | undefined,
  path: string,
  issues: string[],
): unknown {
  const domain = stringDomain(pattern);
  const witness = domain && patternWitness(domain, pattern);
  if (!domain || witness === undefined) {
    issues.push(
      `cannot verify matcher pattern ${JSON.stringify(pattern)} at ${path}`,
    );
    return undefined;
  }
  if (
    schema &&
    permitsType("string", schema.type) &&
    stringFits(domain, schema)
  )
    return witness;
  issues.push(
    `cannot establish schema constraints at ${path} for matcher ${JSON.stringify(pattern)}`,
  );
  return undefined;
}

function matcherWitness(
  found: Schema,
  location: Location,
  expected: unknown,
  path: Path,
  lookup: SchemaLookup,
  issues: string[],
): unknown {
  const pattern = found.$pattern;
  const type = typeof pattern === "string" ? "string" : String(found.$type);
  const schema = schemaForMatcher(location, expected, path, type, lookup);
  const label = path.reduce<string>(
    (name, key) =>
      typeof key === "number" ? `${name}[${key}]` : `${name}.${key}`,
    "value",
  );
  if (typeof pattern === "string")
    return stringMatcher(pattern, schema, label, issues);
  if (
    schema &&
    permitsType(type, schema.type) &&
    only(schema, ["type"]) &&
    Object.hasOwn(TYPE_WITNESSES, type)
  )
    return TYPE_WITNESSES[type];
  issues.push(
    `cannot establish schema constraints at ${label} for matcher ${JSON.stringify(found)}`,
  );
  return undefined;
}

/**
 * Replace each matcher only after proving that its whole domain fits the
 * governing schema. Ajv then checks the unchanged shape and literal values.
 */
export function expectedSchema(
  ref: string,
  expected: unknown,
  lookup: SchemaLookup,
  validate: (ref: string, value: unknown) => string[] | undefined,
): { matcherIssues: string[]; violations: string[] | undefined } {
  const location = lookup(ref);
  const issues: string[] = [];
  const materialize = (value: unknown, path: Path): unknown => {
    const found = matcher(value);
    if (found) {
      if (location === undefined) {
        issues.push(
          `cannot locate the schema for matcher ${JSON.stringify(found)}`,
        );
        return undefined;
      }
      return matcherWitness(found, location, expected, path, lookup, issues);
    }
    if (Array.isArray(value))
      return value.map((child, key) => materialize(child, [...path, key]));
    if (isRecord(value))
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
          key,
          materialize(child, [...path, key]),
        ]),
      );
    return value;
  };
  const value = materialize(expected, []);
  return {
    matcherIssues: issues,
    violations: issues.length === 0 ? validate(ref, value) : [],
  };
}
