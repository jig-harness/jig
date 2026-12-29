/**
 * Scope: the samples the contract check runs through the old and the new
 * validators. Valid samples come from the reconciled inventory: every value
 * an accepted fixture holds where its schema refers to a definition. Hostile
 * samples are mutations of a valid one whose rejection follows from the
 * schema alone (an unknown key, an omitted required field, null where null
 * is not allowed, a number sent as a string, an integer past its bound or
 * past 2^53, a map key outside its pattern), so both validators must refuse
 * them. Opaque samples add keys to a map, which must pass unchanged.
 */
import { isRecord } from "../../lib/record.ts";

export type Json = Record<string, unknown>;

/** A definition by name; names are unique across the documents. */
export interface Definitions {
  get(name: string): Json | undefined;
}

const REF = /#\/\$defs\/([A-Za-z0-9]+)$/;

export const refName = (ref: unknown): string | undefined =>
  typeof ref === "string" ? REF.exec(ref)?.[1] : undefined;

/** The node a schema stands for once its references are followed. */
export function resolved(node: Json, defs: Definitions): Json {
  let current = node;
  for (let hops = 0; hops < 32; hops++) {
    const name = refName(current.$ref);
    const next = name === undefined ? undefined : defs.get(name);
    if (next === undefined) return current;
    current = next;
  }
  return current;
}

/** Whether a node admits null, following references and `oneOf` branches. */
export function admitsNull(node: Json, defs: Definitions): boolean {
  const target = resolved(node, defs);
  if (target.type === "null" || target.const === null) return true;
  return (
    Array.isArray(target.oneOf) &&
    (target.oneOf as Json[]).some((b) => admitsNull(b, defs))
  );
}

/**
 * Every (definition, value) pair inside `value`, read along `schema`: each
 * value sits where the schema refers to that definition. A `oneOf` is walked
 * through every branch, so a pair may be a candidate only; the caller keeps
 * those the old validator accepts.
 */
export function harvest(
  value: unknown,
  schema: Json,
  defs: Definitions,
  into: Map<string, unknown[]>,
  depth = 0,
): void {
  if (depth > 64) return;
  const name = refName(schema.$ref);
  if (name !== undefined) {
    const target = defs.get(name);
    if (target === undefined) return;
    into.set(name, [...(into.get(name) ?? []), value]);
    harvest(value, target, defs, into, depth + 1);
    return;
  }
  for (const [item, child] of childPairs(value, schema))
    harvest(item, child, defs, into, depth + 1);
}

/** Each value inside `value` beside the subschema that governs it. */
function childPairs(value: unknown, schema: Json): [unknown, Json][] {
  const pairs: [unknown, Json][] = ((schema.oneOf as Json[]) ?? []).map(
    (branch) => [value, branch],
  );
  if (Array.isArray(value) && isRecord(schema.items))
    for (const item of value) pairs.push([item, schema.items]);
  if (!isRecord(value)) return pairs;
  const properties = isRecord(schema.properties)
    ? schema.properties
    : undefined;
  const rest = isRecord(schema.additionalProperties)
    ? schema.additionalProperties
    : undefined;
  for (const [key, item] of Object.entries(value)) {
    const child = properties === undefined ? rest : properties[key];
    if (isRecord(child)) pairs.push([item, child]);
  }
  return pairs;
}

/**
 * A mutated sample and why its verdict is known in advance: the old
 * validator's refusal must name one of `reasons` (Ajv error keywords), so a
 * sample refused for some other reason does not pass for this one.
 */
export interface Hostile {
  label: string;
  value: unknown;
  reasons: readonly string[];
}

/** The error keywords each kind of mutation is refused under. */
const REASON = {
  unknownKey: ["additionalProperties"],
  omitted: ["required"],
  nulled: ["type", "const", "enum", "oneOf"],
  wrongType: ["type"],
  listed: ["enum", "const"],
  maximum: ["maximum"],
  minimum: ["minimum"],
  uniqueItems: ["uniqueItems"],
  minItems: ["minItems"],
  maxLength: ["maxLength"],
  maxItems: ["maxItems"],
  keyPattern: ["propertyNames", "pattern"],
  maxProperties: ["maxProperties"],
  closedBranch: ["oneOf", "additionalProperties"],
  misplaced: [
    "type",
    "additionalProperties",
    "required",
    "oneOf",
    "const",
    "enum",
    "propertyNames",
    "pattern",
  ],
} as const;

/** A sample the validators must both accept and leave unchanged. */
export interface Opaque {
  label: string;
  value: unknown;
}

/** `workId` → `work_id`; a name without capitals gets a suffix instead. */
export const snake = (key: string): string => {
  const out = key.replaceAll(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return out === key ? `${key}_x` : out;
};

const clone = <T>(value: T): T => structuredClone(value);

/** `root` with the value at `path` replaced by `make(current)`. */
function replaced(
  root: unknown,
  path: string[],
  make: (at: unknown) => unknown,
): unknown {
  if (path.length === 0) return make(root);
  const copy = clone(root) as Json;
  let at = copy;
  for (const key of path.slice(0, -1)) at = at[key] as Json;
  const last = path.at(-1) as string;
  at[last] = make(at[last]);
  return copy;
}

const OMIT = Symbol("omit");

function setField(
  root: unknown,
  path: string[],
  key: string,
  value: unknown,
): unknown {
  return replaced(root, path, (at) => {
    const object = { ...(at as Json) };
    if (value === OMIT) delete object[key];
    else object[key] = value;
    return object;
  });
}

type Mutation = [string, unknown, readonly string[]];

/** A representable non-integer inside the node's bounds, or undefined when none can satisfy them. */
function fractionInBounds(node: Json, value: number): number | undefined {
  const low = typeof node.minimum === "number" ? node.minimum : -Infinity;
  const high = typeof node.maximum === "number" ? node.maximum : Infinity;
  return [
    typeof node.minimum === "number" ? node.minimum + 0.5 : undefined,
    typeof node.maximum === "number" ? node.maximum - 0.5 : undefined,
    value + 0.5,
    value - 0.5,
    0.5,
    -0.5,
  ].find(
    (candidate): candidate is number =>
      candidate !== undefined &&
      Number.isFinite(candidate) &&
      !Number.isInteger(candidate) &&
      candidate >= low &&
      candidate <= high,
  );
}

function numberMutations(node: Json, value: number, where: string): Mutation[] {
  if (node.type === "number")
    return [
      [`${where}: number sent as a string`, String(value), REASON.wrongType],
    ];
  const out: Mutation[] = [
    [`${where}: integer sent as a string`, String(value), REASON.wrongType],
  ];
  const fraction = fractionInBounds(node, value);
  if (fraction !== undefined)
    out.push([`${where}: fraction in an integer`, fraction, REASON.wrongType]);
  out.push([`${where}: 2^53 (integer overflow)`, 2 ** 53, REASON.maximum]);
  if (
    typeof node.maximum === "number" &&
    node.maximum < Number.MAX_SAFE_INTEGER
  )
    out.push([`${where}: maximum + 1`, node.maximum + 1, REASON.maximum]);
  if (
    typeof node.minimum === "number" &&
    node.minimum > -Number.MAX_SAFE_INTEGER
  )
    out.push([`${where}: minimum - 1`, node.minimum - 1, REASON.minimum]);
  return out;
}

/** `value` extended by repeating its last code point until it has `length` code points (maxLength counts those, not code units). */
function padCodePoints(value: string, length: number): string {
  const points = Array.from(value);
  const last = points.at(-1) ?? "a";
  while (points.length < length) points.push(last);
  return points.join("");
}

function stringMutations(node: Json, value: string, where: string): Mutation[] {
  const out: Mutation[] = [
    [`${where}: number in a string field`, 42, REASON.wrongType],
  ];
  if (typeof node.maxLength === "number")
    out.push([
      `${where}: longer than maxLength`,
      padCodePoints(value, node.maxLength + 1),
      REASON.maxLength,
    ]);
  return out;
}

function scalarMutations(
  node: Json,
  value: unknown,
  where: string,
): Mutation[] {
  const out: Mutation[] = [];
  const listed = Array.isArray(node.enum) || typeof node.const === "string";
  if (listed)
    out.push([
      `${where}: value outside the enum`,
      "__not-a-member__",
      REASON.listed,
    ]);
  const numeric = node.type === "integer" || node.type === "number";
  if (numeric && typeof value === "number")
    out.push(...numberMutations(node, value, where));
  if (node.type === "boolean" && typeof value === "boolean")
    out.push([
      `${where}: boolean sent as a string`,
      String(value),
      REASON.wrongType,
    ]);
  if (node.type === "string" && typeof value === "string")
    out.push(...stringMutations(node, value, where));
  return out;
}

function arrayMutations(
  node: Json,
  value: unknown[],
  where: string,
): Mutation[] {
  const out: Mutation[] = [
    [`${where}: object in a list field`, {}, REASON.wrongType],
  ];
  if (typeof node.maxItems === "number" && value.length > 0)
    out.push([
      `${where}: more than maxItems`,
      Array.from({ length: node.maxItems + 1 }, () => value[0]),
      REASON.maxItems,
    ]);
  if (node.uniqueItems === true && value.length > 0) {
    // A second copy of the first item at the last slot keeps the list's length,
    // so a sample already at maxItems breaks only uniqueness.
    const duplicate =
      value.length >= 2
        ? value.map((item, i) =>
            i === value.length - 1 ? clone(value[0]) : clone(item),
          )
        : typeof node.maxItems === "number" && node.maxItems < 2
          ? undefined
          : [clone(value[0]), clone(value[0])];
    if (duplicate !== undefined)
      out.push([`${where}: a duplicate item`, duplicate, REASON.uniqueItems]);
  }
  if (typeof node.minItems === "number" && node.minItems > 0)
    out.push([
      `${where}: fewer than minItems`,
      value.slice(0, node.minItems - 1),
      REASON.minItems,
    ]);
  return out;
}

interface Collect {
  defs: Definitions;
  hostile: Hostile[];
  opaque: Opaque[];
  root: unknown;
}

function mapMutations(
  node: Json,
  value: Json,
  path: string[],
  c: Collect,
): void {
  const where = `/${path.join("/")}`;
  const pattern = (node.propertyNames as Json | undefined)?.pattern;
  const sampleValue = Object.values(value)[0];
  if (sampleValue === undefined) return;
  const room =
    typeof node.maxProperties === "number"
      ? node.maxProperties - Object.keys(value).length
      : 2;
  if (typeof pattern === "string" && room > 0) {
    const matcher = new RegExp(pattern);
    const keys = ["aB", "zz9Q", "workId", "org/app", "team-1/repo.2"]
      .filter((k) => !(k in value) && matcher.test(k))
      .slice(0, room);
    c.opaque.push({
      label: `${where}: opaque keys ${keys.join(", ")}`,
      value: replaced(c.root, path, (at) => ({
        ...(at as Json),
        ...Object.fromEntries(keys.map((k) => [k, sampleValue])),
      })),
    });
    c.hostile.push({
      label: `${where}: map key outside its pattern`,
      value: replaced(c.root, path, (at) => ({
        ...(at as Json),
        work_id: sampleValue,
      })),
      reasons: REASON.keyPattern,
    });
  }
  const [valueKey] = Object.keys(value);
  if (valueKey !== undefined)
    mutateChild(
      resolved(node.additionalProperties as Json, c.defs),
      node.additionalProperties as Json,
      [...path, valueKey],
      sampleValue,
      c,
    );
  if (typeof node.maxProperties === "number")
    c.hostile.push({
      label: `${where}: more than maxProperties keys`,
      reasons: REASON.maxProperties,
      value: replaced(c.root, path, () =>
        Object.fromEntries(
          Array.from({ length: (node.maxProperties as number) + 1 }, (_, i) => [
            `k${i}`,
            sampleValue,
          ]),
        ),
      ),
    });
}

function fieldMutations(
  node: Json,
  value: Json,
  path: string[],
  c: Collect,
): void {
  const where = `/${path.join("/")}`;
  const properties = node.properties as Record<string, Json>;
  const required = new Set((node.required as string[]) ?? []);
  const present = Object.keys(value);
  const camel = present.find((k) => /[A-Z]/.test(k)) ?? present[0];
  if (camel !== undefined) {
    c.hostile.push({
      label: `${where}: unknown key ${snake(camel)} beside ${camel}`,
      reasons: REASON.unknownKey,
      value: setField(c.root, path, snake(camel), value[camel]),
    });
    c.hostile.push({
      label: `${where}: unknown key ${snake(camel)} in place of ${camel}`,
      reasons: REASON.unknownKey,
      value: replaced(c.root, path, (at) => {
        const { [camel]: moved, ...rest } = at as Json;
        return { ...rest, [snake(camel)]: moved };
      }),
    });
  }
  for (const [key, child] of Object.entries(properties)) {
    if (required.has(key))
      c.hostile.push({
        label: `${where}: required ${key} omitted`,
        reasons: REASON.omitted,
        value: setField(c.root, path, key, OMIT),
      });
    if (!admitsNull(child, c.defs))
      c.hostile.push({
        label: `${where}: null in non-nullable ${key}`,
        reasons: REASON.nulled,
        value: setField(c.root, path, key, null),
      });
    if (!(key in value)) continue;
    mutateChild(resolved(child, c.defs), child, [...path, key], value[key], c);
  }
}

/** Mutations of `item`, held at `path`: a field, a map value or a list item. */
function mutateChild(
  target: Json,
  declared: Json,
  path: string[],
  item: unknown,
  c: Collect,
): void {
  for (const [label, mutated, reasons] of scalarMutations(
    target,
    item,
    `/${path.join("/")}`,
  ))
    c.hostile.push({
      label,
      value: replaced(c.root, path, () => mutated),
      reasons,
    });
  if (declared.$ref === undefined) mutate(target, item, path, c);
}

/** Collects mutations of the value at `path`, descending through inline objects. */
function mutate(node: Json, value: unknown, path: string[], c: Collect): void {
  if (isRecord(value) && isRecord(node.properties))
    fieldMutations(node, value, path, c);
  else if (
    isRecord(value) &&
    node.type === "object" &&
    isRecord(node.additionalProperties)
  )
    mapMutations(node, value, path, c);
  else if (Array.isArray(value) && node.type === "array") {
    for (const [label, mutated, reasons] of arrayMutations(
      node,
      value,
      `/${path.join("/")}`,
    ))
      c.hostile.push({
        label,
        value: replaced(c.root, path, () => mutated),
        reasons,
      });
    const [first] = value;
    if (first !== undefined && isRecord(node.items))
      mutateChild(
        resolved(node.items, c.defs),
        node.items,
        [...path, "0"],
        first,
        c,
      );
  }
}

/** The hostile and opaque samples derived from one valid sample of `schema`. */
export function derived(
  schema: Json,
  sample: unknown,
  defs: Definitions,
): { hostile: Hostile[]; opaque: Opaque[] } {
  const c: Collect = { defs, hostile: [], opaque: [], root: sample };
  const node = resolved(schema, defs);
  const branches =
    Array.isArray(node.oneOf) && node.properties === undefined
      ? (node.oneOf as Json[]).map((b) => resolved(b, defs))
      : undefined;
  if (branches !== undefined && isRecord(sample))
    c.hostile.push({
      label: "/: unknown key beside a closed branch",
      value: { ...sample, unknown_key: true },
      reasons: REASON.closedBranch,
    });
  else mutate(node, sample, [], c);
  // A nullable wrapper has one branch besides null; its mutations are that branch's.
  const single = branches?.filter((b) => b.type !== "null" && b.const !== null);
  const scalarNode = single?.length === 1 ? (single[0] as Json) : node;
  if (!isRecord(sample) && !Array.isArray(sample))
    for (const [label, mutated, reasons] of scalarMutations(
      scalarNode,
      sample,
      "",
    ))
      c.hostile.push({ label, value: mutated, reasons });
  c.hostile.push({
    label: "/: a closed object where this value belongs",
    value: { unknown_key: true },
    reasons: REASON.misplaced,
  });
  if (!admitsNull(node, defs))
    c.hostile.push({ label: "/: null", value: null, reasons: REASON.nulled });
  return c;
}

/** Strings tried, in order, where a pattern constrains a synthesized value. */
const STRING_SEEDS = ["a", "a1", "ab", "x", "0", "A", "a.b", "a-b", "aa:bb"];

function stringSample(node: Json): string | undefined {
  const min = typeof node.minLength === "number" ? node.minLength : 0;
  const max = typeof node.maxLength === "number" ? node.maxLength : 64;
  const pattern =
    typeof node.pattern === "string"
      ? new RegExp(node.pattern, "u")
      : undefined;
  for (const seed of STRING_SEEDS) {
    const text = seed.padEnd(Math.max(min, seed.length), seed.at(-1));
    if (text.length <= max && (pattern === undefined || pattern.test(text)))
      return text;
  }
  return undefined;
}

/** Where a synthesized value may come from: harvested values first. */
export interface Sources {
  defs: Definitions;
  /** A valid sample of the named definition, if one is known. */
  known(name: string): unknown;
}

function objectSamples(node: Json, sources: Sources, depth: number): unknown[] {
  const properties = node.properties as Record<string, Json>;
  const required = new Set((node.required as string[]) ?? []);
  const minimal: Json = {};
  const full: Json = {};
  for (const [key, child] of Object.entries(properties)) {
    const value = synthesize(child, sources, depth + 1)[0];
    if (value === undefined) {
      if (required.has(key)) return [];
      continue;
    }
    full[key] = value;
    if (required.has(key)) minimal[key] = value;
  }
  return [minimal, full];
}

/**
 * Candidate values for `node`, built from its schema and the known samples of
 * the definitions it refers to. The caller keeps a candidate only when the
 * old validator accepts it, so a wrong guess costs nothing but a retry.
 */
export function synthesize(node: Json, sources: Sources, depth = 0): unknown[] {
  if (depth > 24) return [];
  const name = refName(node.$ref);
  if (name !== undefined) {
    const known = sources.known(name);
    if (known !== undefined) return [known];
    const target = sources.defs.get(name);
    return target === undefined ? [] : synthesize(target, sources, depth + 1);
  }
  if ("const" in node) return [node.const];
  if (Array.isArray(node.enum)) return [node.enum[0]];
  if (node.type === undefined && Array.isArray(node.oneOf))
    return (node.oneOf as Json[])
      .flatMap((b) => synthesize(b, sources, depth + 1))
      .slice(0, 6);
  return typedSamples(node, sources, depth);
}

const SCALARS: Record<string, (node: Json) => unknown[]> = {
  string: (node) => {
    const text = stringSample(node);
    return text === undefined ? [] : [text];
  },
  integer: (node) => [typeof node.minimum === "number" ? node.minimum : 0],
  number: (node) => [typeof node.minimum === "number" ? node.minimum : 0],
  boolean: () => [true],
  null: () => [null],
};

function typedSamples(node: Json, sources: Sources, depth: number): unknown[] {
  const scalar = SCALARS[String(node.type)];
  if (scalar !== undefined) return scalar(node);
  if (node.type === "array") {
    const item = synthesize(node.items as Json, sources, depth + 1)[0];
    const count = Math.max(
      typeof node.minItems === "number" ? node.minItems : 0,
      1,
    );
    return item === undefined
      ? [[]]
      : [Array.from({ length: count }, () => item), []];
  }
  if (node.type !== "object") return [];
  return isRecord(node.properties) ? objectSamples(node, sources, depth) : [{}];
}
