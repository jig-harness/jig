/**
 * The configuration schema (`config-schema.yaml`): every field of
 * `.config/jig.yaml`, and the check of a repository's file against it.
 *
 * The check reports what the skills would do with each value: a key they
 * ignore (unknown, so probably misspelt), a key they refuse (in a strict map,
 * or a refused section), a section no skill reads any more, a value of the
 * wrong shape, and a field kept only under an older name.
 */
import { isMapping as isRecord } from "../../../../../../plugin/shared/config-layers.ts";
import { reviewSizeBounds } from "../../../../../../plugin/shared/pickup/review-size.ts";
import { load } from "../../../../../../plugin/shared/yaml.ts";
import { noEffectFindings, readerProblem } from "./field-readers.ts";
import { isSince } from "./repo.ts";
import { CONFIG_SCHEMA } from "./shipped.ts";
import {
  LensConfigError,
  triggerOf,
} from "../../../shared/review-lenses/lens-file.ts";

const FIELD_TYPES = [
  "string",
  "command",
  "path",
  "regex",
  "boolean",
  "integer",
  "number",
  "enum",
  "list",
  "map",
  "any",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** A nested value's type: a type name, or a list or map with its own entries' types. */
export type TypeSpec =
  | FieldType
  | {
      type: FieldType;
      items?: Items;
      values_type?: TypeSpec;
      pattern?: string;
      min?: number;
      max?: number;
      nonempty?: boolean;
      /** list: entries must be distinct. */
      distinct?: boolean;
      /** `null` is a value the skill reads as not set. */
      nullable?: boolean;
      fields?: Record<string, TypeSpec>;
      optional?: string[];
      /** enum: the allowed values. */
      values?: string[];
    }
  | { one_of: TypeSpec[]; type?: never };

/**
 * A list's entries: one type for all, or mappings with a type per key, the
 * keys in `optional` allowed to be absent, and an entry of the `or` type
 * accepted instead of a mapping (a login, or `{login, …}`).
 */
export type Items =
  | TypeSpec
  | { fields: Record<string, TypeSpec>; optional?: string[]; or?: TypeSpec };

export interface Field {
  path: string;
  /** Absent when `one_of` lists the alternatives. */
  type?: FieldType;
  /** Alternatives, one of which accepts the value; for a field that is one of two shapes. */
  one_of?: TypeSpec[];
  values?: string[];
  min?: number;
  max?: number;
  excluded?: number[];
  pattern?: string;
  nullable?: boolean;
  allow_empty?: boolean;
  items?: Items;
  distinct?: boolean;
  nonempty?: boolean;
  keys?: string[];
  values_type?: TypeSpec;
  exists?: "required" | "expected" | "machine";
  /** On a path field: the path must be a regular file, not just exist. */
  file?: boolean;
  read_by: string[];
  /** The last release whose dispatcher read the field, once nothing reads it. */
  retired_reader?: string;
  repository_only?: boolean;
  user_only?: boolean;
  default?: unknown;
  deprecated?: string;
  since?: string;
}

export interface Schema {
  strict: string[];
  /** Sections and fields whose `null` the skills refuse rather than read as not set. */
  null_refused: string[];
  refused: Record<string, string>;
  /** Sections no skill reads, with what that means for a file that keeps one. */
  retired: Record<string, string>;
  fields: Field[];
  machineFields?: Field[];
}

export type Severity = "error" | "warning" | "suggestion" | "info";

/**
 * One finding about the configuration. `id` is stable across runs, so a team
 * can decline it in the audit record as `config/<id>`.
 */
export interface Finding {
  id: string;
  severity: Severity;
  message: string;
}

const FIELD_KEYS = new Set([
  "type",
  "one_of",
  "values",
  "min",
  "max",
  "excluded",
  "pattern",
  "nullable",
  "allow_empty",
  "items",
  "distinct",
  "nonempty",
  "keys",
  "values_type",
  "exists",
  "file",
  "read_by",
  "retired_reader",
  "repository_only",
  "user_only",
  "default",
  "deprecated",
  "since",
]);

function isType(v: unknown): v is FieldType {
  return (FIELD_TYPES as readonly unknown[]).includes(v);
}

function stringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");
}

type Entry = Record<string, unknown>;

/** Only integer and number value checks enforce min and max. */
function boundsProblem(entry: Entry): string | null {
  for (const key of ["min", "max"]) {
    const bound = entry[key];
    if (bound === undefined) continue;
    if (typeof bound !== "number") return `${key} must be a number`;
    if (entry.type !== "integer" && entry.type !== "number")
      return `${key} applies only to integer and number`;
  }
  return null;
}

const SPEC_KEYS = new Set([
  "type",
  "one_of",
  "items",
  "values_type",
  "pattern",
  "min",
  "max",
  "nonempty",
  "distinct",
  "nullable",
  "fields",
  "optional",
  "values",
]);

function validMappingFields(spec: Record<string, unknown>): boolean {
  if (spec.fields === undefined) return spec.optional === undefined;
  if (spec.type !== "map" || !isRecord(spec.fields)) return false;
  const fields = spec.fields;
  return (
    Object.values(fields).every(validSpec) &&
    (spec.optional === undefined ||
      (stringList(spec.optional) &&
        spec.optional.every((k) => Object.hasOwn(fields, k))))
  );
}

/** Whether a nested spec's `items` and `values` fit its type: a list's items, an enum's values. */
function validNested(spec: Record<string, unknown>): boolean {
  const items =
    spec.type === "list" ? validItems(spec.items) : spec.items === undefined;
  const values =
    spec.type === "enum" ? stringList(spec.values) : spec.values === undefined;
  const nonempty =
    spec.type === "list"
      ? spec.nonempty === undefined || typeof spec.nonempty === "boolean"
      : spec.nonempty === undefined;
  const distinct =
    spec.type === "list"
      ? spec.distinct === undefined || typeof spec.distinct === "boolean"
      : spec.distinct === undefined;
  const nullable =
    spec.nullable === undefined || typeof spec.nullable === "boolean";
  return (
    items &&
    values &&
    nonempty &&
    distinct &&
    nullable &&
    validMappingFields(spec)
  );
}

/** Whether `spec` is a type name, or a list or map spec with typed entries. */
function validSpec(spec: unknown): boolean {
  if (isType(spec)) return true;
  if (!isRecord(spec)) return false;
  if (Object.hasOwn(spec, "one_of"))
    return (
      Object.keys(spec).length === 1 &&
      Array.isArray(spec.one_of) &&
      spec.one_of.length > 0 &&
      spec.one_of.every(validSpec)
    );
  if (!isType(spec.type)) return false;
  if (Object.keys(spec).some((k) => !SPEC_KEYS.has(k))) return false;
  if (boundsProblem(spec) !== null) return false;
  if (!validNested(spec)) return false;
  if (!validSpecPattern(spec.type, spec.pattern)) return false;
  return spec.values_type === undefined
    ? true
    : spec.type === "map" && validSpec(spec.values_type);
}

/** The types whose values are text, and so the only ones a `pattern` constrains. */
const PATTERN_TYPES: ReadonlySet<unknown> = new Set([
  "string",
  "command",
  "path",
]);

/**
 * What is wrong with a `pattern` on a value of `type`, or null when it is
 * absent or a string on a text type. A malformed pattern throws the regular
 * expression's own error.
 */
function patternProblem(type: unknown, pattern: unknown): string | null {
  if (pattern === undefined) return null;
  if (typeof pattern !== "string")
    return "pattern must be a regular expression";
  if (!PATTERN_TYPES.has(type))
    return "pattern applies only to string, command and path";
  new RegExp(pattern);
  return null;
}

/** Whether a spec's `pattern`, when present, is one its type enforces. */
function validSpecPattern(type: unknown, pattern: unknown): boolean {
  return patternProblem(type, pattern) === null;
}

/** Whether a list field's `items` is a type spec or maps keys to type specs. */
function validItems(items: unknown): boolean {
  if (validSpec(items)) return true;
  if (!isRecord(items) || !isRecord(items.fields)) return false;
  const fields = items.fields;
  return (
    Object.keys(items).every((k) => ["fields", "optional", "or"].includes(k)) &&
    Object.values(fields).every(validSpec) &&
    (items.optional === undefined ||
      (stringList(items.optional) &&
        items.optional.every((k) => Object.hasOwn(fields, k)))) &&
    (items.or === undefined || validSpec(items.or))
  );
}

/** A check that `key`, when present, is true or false. */
const flag =
  (key: string) =>
  (e: Entry): string | null =>
    e[key] !== undefined && typeof e[key] !== "boolean"
      ? `${key} must be true or false`
      : null;

/**
 * The checks of one schema entry, in order: each returns what is wrong with
 * the entry, or null. A malformed `pattern` throws the regular expression's
 * own error.
 */
const UNION_FIELD_KEYS = new Set([
  "one_of",
  "read_by",
  "repository_only",
  "user_only",
  "default",
  "nullable",
  "deprecated",
  "since",
]);
/** Field types whose config-fit checks dispatch on `field.type`, so a field-level `one_of` cannot carry them. */
const FIT_DISPATCHED_TYPES: ReadonlySet<FieldType> = new Set([
  "command",
  "path",
  "list",
]);

function unionAlternativeProblem(spec: unknown): string | null {
  if (typeof spec === "string")
    return FIT_DISPATCHED_TYPES.has(spec as FieldType)
      ? `one_of cannot include ${spec} on a field`
      : null;
  if (!isRecord(spec)) return null;
  if (Object.hasOwn(spec, "one_of") && Array.isArray(spec.one_of))
    return (
      spec.one_of.map(unionAlternativeProblem).find((p) => p !== null) ?? null
    );
  if (spec.nullable !== undefined)
    return "nullable belongs on the one_of field, not an alternative";
  return typeof spec.type === "string" &&
    FIT_DISPATCHED_TYPES.has(spec.type as FieldType)
    ? `one_of cannot include ${spec.type} on a field`
    : null;
}

function unionFieldProblem(entry: Entry): string | null {
  const alts = entry.one_of;
  if (
    entry.type !== undefined ||
    !Array.isArray(alts) ||
    alts.length === 0 ||
    !alts.every(validSpec)
  )
    return "one_of must list types";
  const badKey = Object.keys(entry).find((k) => !UNION_FIELD_KEYS.has(k));
  if (badKey !== undefined) return `${badKey} does not apply to a one_of field`;
  return alts.map(unionAlternativeProblem).find((p) => p !== null) ?? null;
}

const ENTRY_CHECKS: ((entry: Entry) => string | null)[] = [
  (e) =>
    e.one_of !== undefined
      ? unionFieldProblem(e)
      : isType(e.type)
        ? null
        : "unknown type",
  readerProblem,
  (e) =>
    e.type === "enum" && !stringList(e.values) ? "an enum needs values" : null,
  (e) =>
    e.values !== undefined && !stringList(e.values)
      ? "values must be a list of words"
      : null,
  boundsProblem,
  (e) =>
    e.excluded !== undefined &&
    (e.type !== "integer" ||
      !Array.isArray(e.excluded) ||
      !e.excluded.every((n) => Number.isSafeInteger(n)))
      ? "excluded must be a list of whole numbers on an integer"
      : null,
  (e) =>
    Array.isArray(e.excluded) &&
    e.excluded.some(
      (n) =>
        (typeof e.min === "number" && n < e.min) ||
        (typeof e.max === "number" && n > e.max),
    )
      ? "excluded must lie within min and max"
      : null,
  (e) => patternProblem(e.type, e.pattern),
  (e) =>
    e.keys !== undefined && !stringList(e.keys) ? "keys must be a list" : null,
  (e) =>
    e.values_type !== undefined && !validSpec(e.values_type)
      ? "values_type must be a type"
      : null,
  (e) =>
    e.type === "list" && !validItems(e.items) ? "a list needs items" : null,
  (e) =>
    e.type !== "list" && e.items !== undefined
      ? "items belong to a list field"
      : null,
  (e) =>
    e.exists !== undefined &&
    e.exists !== "required" &&
    e.exists !== "expected" &&
    e.exists !== "machine"
      ? "exists is required, expected or machine"
      : null,
  (e) =>
    e.file !== undefined && e.type !== "path"
      ? "file belongs to a path field"
      : null,
  flag("repository_only"),
  flag("user_only"),
  flag("file"),
  (e) =>
    e.repository_only === true && e.user_only === true
      ? "a field is repository_only or user_only, not both"
      : null,
  (e) =>
    e.default !== undefined && fieldSpecProblem(e.default, e) !== null
      ? "default must be a value the field accepts"
      : null,
  flag("nullable"),
  flag("allow_empty"),
  flag("distinct"),
  flag("nonempty"),
  (e) =>
    e.deprecated !== undefined && typeof e.deprecated !== "string"
      ? "deprecated must be a message"
      : null,
  (e) =>
    e.since !== undefined && !isSince(e.since)
      ? "since must be a version such as 1.2.0, or next until its release"
      : null,
];

/** Parse one field entry; throws naming the field and what is wrong. */
function parseField(path: string, entry: unknown, machine = false): Field {
  const at = `config schema: ${path}`;
  const validPath = machine
    ? /^[a-z_]+(\.[a-z_]+)*$/.test(path)
    : /^[a-z_]+(\.[a-z_]+)+$/.test(path);
  if (!validPath)
    throw new Error(
      `${at}: a field path is ${machine ? "field or section.field" : "section.field"}`,
    );
  if (!isRecord(entry)) throw new Error(`${at}: must be a mapping`);
  for (const key of Object.keys(entry))
    if (!FIELD_KEYS.has(key)) throw new Error(`${at}: unknown key ${key}`);
  for (const check of ENTRY_CHECKS) {
    const problem = check(entry);
    if (problem !== null) throw new Error(`${at}: ${problem}`);
  }
  return { path, ...entry } as unknown as Field;
}

/** A map from a section to a message (`refused`, `retired`); throws naming it otherwise. */
function sectionMessages(value: unknown, name: string): Record<string, string> {
  if (
    !isRecord(value) ||
    Object.values(value).some((m) => typeof m !== "string")
  )
    throw new Error(`config schema: ${name} must map a section to a message`);
  return value as Record<string, string>;
}

/** Refuse a `retired` section the schema also declares as live. */
function checkRetired(
  schema: Schema,
  index: ReturnType<typeof indexSchema>,
): void {
  for (const section of Object.keys(schema.retired)) {
    if (
      index.byPath.has(section) ||
      index.prefixes.has(section) ||
      schema.strict.includes(section) ||
      Object.hasOwn(schema.refused, section)
    )
      throw new SchemaRetiredError(
        `config schema: retired names ${section}, which the schema also declares`,
      );
  }
}

/** Parse and check the schema; throws naming the first malformed entry. */
export function parseSchema(raw: unknown): Schema {
  if (!isRecord(raw) || raw.version !== 1)
    throw new Error("config schema: expected version: 1");
  if (!stringList(raw.strict))
    throw new Error("config schema: strict must be a list of field paths");
  const refused = sectionMessages(raw.refused, "refused");
  const retired = sectionMessages(raw.retired ?? {}, "retired");
  if (!isRecord(raw.fields))
    throw new Error("config schema: fields must be a mapping");
  const machineFields = raw.machine_fields ?? {};
  if (!isRecord(machineFields))
    throw new SchemaMachineFieldsError(
      "config schema: machine_fields must be a mapping",
    );
  const nullRefused = raw.null_refused ?? [];
  if (!stringList(nullRefused))
    throw new SchemaNullRefusedError(
      "config schema: null_refused must be a list of section or field paths",
    );
  const schema: Schema = {
    strict: raw.strict,
    null_refused: nullRefused,
    refused,
    retired,
    machineFields: Object.entries(machineFields).map(([path, entry]) =>
      parseField(path, entry, true),
    ),
    fields: Object.entries(raw.fields).map(([path, entry]) =>
      parseField(path, entry),
    ),
  };
  const index = indexSchema(schema);
  checkRetired(schema, index);
  for (const path of schema.null_refused) {
    const field = index.byPath.get(path);
    if (!field && !index.prefixes.has(path))
      throw new SchemaNullRefusedError(
        `config schema: null_refused names ${path}, which is not a section or field`,
      );
    if (field?.nullable)
      throw new SchemaNullRefusedError(
        `config schema: null_refused names ${path}, which is nullable`,
      );
  }
  return schema;
}

class SchemaMachineFieldsError extends Error {
  override readonly name = "SchemaMachineFieldsError";
}

/** A `null_refused` list that does not name the schema's own refusable paths. */
class SchemaNullRefusedError extends Error {
  override readonly name = "SchemaNullRefusedError";
}

/** A `retired` section the schema also declares as live. */
class SchemaRetiredError extends Error {
  override readonly name = "SchemaRetiredError";
}

/** The configuration schema the plugin ships. */
export function loadSchema(): Schema {
  return parseSchema(load(CONFIG_SCHEMA.text));
}

/** The value at a dotted path of a configuration, or undefined. */
export function at(config: Record<string, unknown>, path: string): unknown {
  let node: unknown = config;
  for (const part of path.split(".")) {
    if (!isRecord(node)) return undefined;
    node = node[part];
  }
  return node;
}

/** Edit distance, for the "did you mean" on an unknown key. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j] ?? 0;
      row[j] = Math.min(
        (row[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        previous + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      previous = current;
    }
  }
  return row[b.length] ?? 0;
}

function suggestion(key: string, candidates: string[]): string {
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const d = distance(key, candidate);
    if (d < bestDistance) [best, bestDistance] = [candidate, d];
  }
  return best !== null && bestDistance <= Math.max(2, key.length / 3)
    ? ` Did you mean ${best}?`
    : "";
}

const isText = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";

function textProblem(value: unknown, field?: Field): string | null {
  if (field?.allow_empty && value === "") return null;
  if (!isText(value)) return "must be a nonempty string";
  if (field?.pattern && !new RegExp(field.pattern).test(value))
    return `must match ${field.pattern}`;
  return null;
}

function regexProblem(value: unknown): string | null {
  if (!isText(value)) return "must be a regular expression";
  try {
    new RegExp(value);
    return null;
  } catch (e) {
    return `is not a valid regular expression: ${e instanceof Error ? e.message : e}`;
  }
}

/** Whether `value` is a number `kind` accepts within the field's `min` and `max`; else what it must be. */
function boundedNumber(
  value: unknown,
  field: Field | undefined,
  kind: { name: string; accepts: (n: number) => boolean },
): string | null {
  const min = field?.min ?? Number.NEGATIVE_INFINITY;
  const max = field?.max ?? Number.POSITIVE_INFINITY;
  if (
    typeof value === "number" &&
    kind.accepts(value) &&
    value >= min &&
    value <= max
  )
    return null;
  const limits = [
    field?.min === undefined ? null : `≥ ${min}`,
    field?.max === undefined ? null : `≤ ${max}`,
  ].filter((l) => l !== null);
  return [kind.name, limits.join(" and ")].join(" ").trim();
}

function integerProblem(value: unknown, field?: Field): string | null {
  const words = field?.values ?? [];
  if (typeof value === "string" && words.includes(value)) return null;
  const bound = boundedNumber(value, field, {
    name: "a whole number",
    accepts: Number.isSafeInteger,
  });
  const holes = field?.excluded ?? [];
  if (bound === null && typeof value === "number" && holes.includes(value))
    return `must not be ${holes.join(" or ")}`;
  return bound === null ? null : `must be ${[bound, ...words].join(" or ")}`;
}

/** A number, whole or not, within the field's `min` and `max`. */
function numberProblem(value: unknown, field?: Field): string | null {
  const bound = boundedNumber(value, field, {
    name: "a number",
    accepts: Number.isFinite,
  });
  return bound === null ? null : `must be ${bound}`;
}

function enumProblem(value: unknown, field?: Field): string | null {
  const values = field?.values ?? [];
  return values.includes(value as string)
    ? null
    : `must be one of ${values.join(", ")}`;
}

/** What is wrong with a value of a nested type spec, or null. */
function specProblem(value: unknown, spec: TypeSpec): string | null {
  if (typeof spec === "string") return typeProblem(value, spec);
  if ("one_of" in spec)
    return spec.one_of.some(
      (alternative) => specProblem(value, alternative) === null,
    )
      ? null
      : `must be one of ${spec.one_of.map(specDescription).join(", ")}`;
  if (value === null && spec.nullable === true) return null;
  return typeProblem(value, spec.type, spec as Field);
}

function specDescription(spec: TypeSpec): string {
  if (typeof spec === "string") return spec;
  if ("one_of" in spec) return spec.one_of.map(specDescription).join(" or ");
  return spec.type;
}

type MappingFields = {
  fields: Record<string, TypeSpec>;
  optional?: string[];
};

function mappingFieldsOf(spec: TypeSpec | Items): MappingFields | null {
  if (typeof spec === "string" || !("fields" in spec)) return null;
  if (spec.fields === undefined) return null;
  return {
    fields: spec.fields,
    ...(spec.optional === undefined ? {} : { optional: spec.optional }),
  };
}

/** What is wrong with entry `label` of a list whose items are of `items`. */
function listEntryProblem(
  entry: unknown,
  items: Items,
  label: string,
): string | null {
  const mapping = mappingFieldsOf(items);
  if (mapping === null) {
    const problem = specProblem(entry, items as TypeSpec);
    return problem ? `${label} ${problem}` : null;
  }
  const alternative = (items as { or?: TypeSpec }).or;
  if (alternative !== undefined && !isRecord(entry)) {
    const problem = specProblem(entry, alternative);
    return problem ? `${label} ${problem}, or a mapping` : null;
  }
  if (!isRecord(entry)) return `${label} must be a mapping`;
  const problem = mappingEntryProblem(entry, mapping, label);
  // A mapping the fields refuse may still satisfy the alternative.
  if (problem !== null && alternative !== undefined)
    return specProblem(entry, alternative) === null ? null : problem;
  return problem;
}

/** What is wrong with a mapping entry of a list whose items have `fields`. */
function mappingEntryProblem(
  entry: Record<string, unknown>,
  items: MappingFields,
  label: string,
): string | null {
  for (const key of Object.keys(entry))
    if (!Object.hasOwn(items.fields, key))
      return `${label} has unknown key ${key} (known: ${Object.keys(items.fields).join(", ")})`;
  for (const [key, keyType] of Object.entries(items.fields)) {
    if (entry[key] === undefined && items.optional?.includes(key)) continue;
    const problem =
      entry[key] === undefined
        ? "is missing"
        : specProblem(entry[key], keyType);
    if (problem) return `${label}: ${key} ${problem}`;
  }
  return null;
}

function listProblem(value: unknown, field?: Field): string | null {
  if (!Array.isArray(value)) return "must be a list";
  if (field?.nonempty && value.length === 0) return "must not be empty";
  if (field?.distinct && new Set(value).size !== value.length)
    return "must hold distinct entries";
  const items = field?.items ?? "any";
  for (const [i, entry] of value.entries()) {
    const problem = listEntryProblem(entry, items, `entry ${i + 1}`);
    if (problem) return problem;
  }
  return null;
}

/** What review refuses in the additions to lens triggers: an unknown key or a pattern that does not compile. */
function lensTriggersProblem(value: Record<string, unknown>): string | null {
  for (const [id, additions] of Object.entries(value)) {
    try {
      triggerOf(additions, id);
    } catch (error) {
      if (error instanceof LensConfigError) return error.message;
      throw error;
    }
  }
  return null;
}

function mapValueProblem(
  entry: unknown,
  spec: TypeSpec,
  key: string,
): string | null {
  const mapping = mappingFieldsOf(spec);
  if (mapping !== null) {
    if (!isRecord(entry)) return `entry ${key} must be a mapping`;
    return mappingEntryProblem(entry, mapping, `entry ${key}`);
  }
  const problem = specProblem(entry, spec);
  return problem === null ? null : `entry ${key} ${problem}`;
}

function mapProblem(value: unknown, field?: Field): string | null {
  if (!isRecord(value)) return "must be a mapping";
  if (field?.path === "dispatch.review_size" && !reviewSizeBounds(value))
    return "must give positive integers for max_lines and max_files";
  if (field?.path === "review.lenses.triggers") {
    const lens = lensTriggersProblem(value);
    if (lens) return lens;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key.trim() === "") return "has a blank key";
    if (field?.keys && !field.keys.includes(key))
      return `has unknown key ${key} (known: ${field.keys.join(", ")})`;
    const problem = mapValueProblem(entry, field?.values_type ?? "string", key);
    if (problem) return problem;
  }
  return null;
}

/** What is wrong with a value of each type, or null. */
const TYPE_PROBLEMS: Record<
  FieldType,
  (value: unknown, field?: Field) => string | null
> = {
  string: textProblem,
  command: textProblem,
  path: textProblem,
  regex: regexProblem,
  boolean: (value) =>
    typeof value === "boolean" ? null : "must be true or false",
  integer: integerProblem,
  number: numberProblem,
  enum: enumProblem,
  list: listProblem,
  map: mapProblem,
  any: () => null,
};

function typeProblem(
  value: unknown,
  type: FieldType,
  field?: Field,
): string | null {
  return TYPE_PROBLEMS[type](value, field);
}

/** What is wrong with a value of a field entry or a parsed field, or null. */
function fieldSpecProblem(value: unknown, field: Field | Entry): string | null {
  if (value === null && field.nullable === true) return null;
  if (field.one_of !== undefined)
    return specProblem(value, { one_of: field.one_of as TypeSpec[] });
  return typeProblem(value, field.type as FieldType, field as Field);
}

/** What the walk over a configuration knows about the schema. */
interface SchemaIndex {
  schema: Schema;
  byPath: Map<string, Field>;
  /** Every section path above a field, such as `review` and `review.taxonomy`. */
  prefixes: Set<string>;
}

function indexSchema(schema: Schema): SchemaIndex {
  const prefixes = new Set<string>();
  for (const field of schema.fields) {
    const parts = field.path.split(".");
    for (let i = 1; i < parts.length; i++)
      prefixes.add(parts.slice(0, i).join("."));
  }
  return {
    schema,
    byPath: new Map(schema.fields.map((f) => [f.path, f])),
    prefixes,
  };
}

/** The keys the schema knows directly under `prefix` (the top level for ""). */
function knownKeys(index: SchemaIndex, prefix: string): string[] {
  if (!prefix) return [...index.prefixes].filter((p) => !p.includes("."));
  return [...index.byPath.keys(), ...index.prefixes]
    .filter((p) => p.startsWith(`${prefix}.`))
    .map((p) => p.slice(prefix.length + 1).split(".")[0] ?? "");
}

/** The error for a `null` the skills refuse at `path`. */
function refusedNullFinding(path: string): Finding {
  return {
    id: `null:${path}`,
    severity: "error",
    message: `${path} is null, which the skills refuse rather than read as not set; remove it or give it a value`,
  };
}

/** A field only the host may set, in the file the audit judges: refused whatever its value. */
function userOnlyFinding(path: string): Finding {
  return {
    id: `user-only:${path}`,
    severity: "error",
    message: `${path} is the host's to set, in its user file: every skill refuses a repository's file that sets it, whatever its value, so remove it here (CONFIGURATION.md § Configuration layers)`,
  };
}

/** A known field's value: only the host's to set, null where it is not nullable, the wrong shape, an older name. */
function knownFieldFindings(
  index: SchemaIndex,
  path: string,
  value: unknown,
  field: Field,
): Finding[] {
  if (field.user_only) return [userOnlyFinding(path)];
  const findings: Finding[] = [];
  const problem = value === null ? null : fieldSpecProblem(value, field);
  if (value === null && index.schema.null_refused.includes(path))
    findings.push(refusedNullFinding(path));
  else if (value === null && !field.nullable)
    findings.push({
      id: `null:${path}`,
      severity: "info",
      message: `${path} is null, which the skills read as not set; remove it or give it a value`,
    });
  if (problem)
    findings.push({
      id: `type:${path}`,
      severity: "error",
      message: `${path} ${problem}`,
    });
  if (field.deprecated)
    findings.push({
      id: `deprecated:${path}`,
      severity: "warning",
      message: `${path} is an older name: ${field.deprecated}`,
    });
  return [...findings, ...noEffectFindings(field, value)];
}

function unknownKeyFinding(
  index: SchemaIndex,
  prefix: string,
  key: string,
  path: string,
): Finding {
  const strict = index.schema.strict.includes(prefix);
  return {
    id: `unknown:${path}`,
    severity: strict ? "error" : "warning",
    message: `${path} is not a Jig field: ${
      strict
        ? "the skills refuse an unknown key here."
        : "the skills ignore it, so a misspelt field keeps its default."
    }${suggestion(key, knownKeys(index, prefix))}`,
  };
}

/**
 * A section's findings: none when null (an error where the skills refuse a
 * null section), an error when not a mapping, else its keys'.
 */
function sectionFindings(
  index: SchemaIndex,
  path: string,
  value: unknown,
): Finding[] {
  if (value === null)
    return index.schema.null_refused.includes(path)
      ? [refusedNullFinding(path)]
      : [];
  if (!isRecord(value))
    return [
      {
        id: `type:${path}`,
        severity: "error",
        message: `${path} must be a mapping`,
      },
    ];
  return walk(index, value, path);
}

/** The findings for one key of the configuration. */
function keyFindings(
  index: SchemaIndex,
  prefix: string,
  key: string,
  value: unknown,
): Finding[] {
  const path = prefix ? `${prefix}.${key}` : key;
  if (!prefix && Object.hasOwn(index.schema.refused, key))
    return [
      {
        id: `refused:${key}`,
        severity: "error",
        message: `${key} is refused: ${index.schema.refused[key]}`,
      },
    ];
  if (!prefix && Object.hasOwn(index.schema.retired, key))
    return [
      {
        id: `retired:${key}`,
        severity: "info",
        message: `${key} no longer has an effect: ${index.schema.retired[key]}`,
      },
    ];
  const field = index.byPath.get(path);
  if (field) return knownFieldFindings(index, path, value, field);
  if (index.prefixes.has(path)) return sectionFindings(index, path, value);
  return [unknownKeyFinding(index, prefix, key, path)];
}

function walk(
  index: SchemaIndex,
  node: Record<string, unknown>,
  prefix: string,
): Finding[] {
  return Object.entries(node).flatMap(([key, value]) =>
    keyFindings(index, prefix, key, value),
  );
}

/**
 * Check a parsed configuration against the schema. Reports every key the
 * schema does not know (an error inside a strict map, a warning elsewhere,
 * since the skills ignore it there), every refused or retired section, every
 * value of the wrong shape and every field kept under a deprecated name.
 */
export function checkConfig(
  config: Record<string, unknown>,
  schema: Schema,
): Finding[] {
  return walk(indexSchema(schema), config, "");
}
