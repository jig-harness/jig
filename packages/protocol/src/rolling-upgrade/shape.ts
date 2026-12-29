// Scope: readers for closed JSON shapes, which the signed files and messages of
// a rolling upgrade are made of. Imports nothing, so a browser can use them.

type ShapeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly at: string };

type JsonSchema = Readonly<Record<string, unknown>>;

export interface ShapeReader<T> {
  (value: unknown, at: string): ShapeResult<T>;
  /** The rule as a JSON Schema. It takes all that the reader takes, and says in
   * a `description` what no keyword can. A reader written by hand has none
   * until it says so with `described`. */
  readonly schema?: (() => JsonSchema) | undefined;
}

type ShapeFields = Readonly<Record<string, ShapeReader<unknown>>>;
type ShapeValues<S extends ShapeFields> = {
  readonly [K in keyof S]: S[K] extends ShapeReader<infer T> ? T : never;
};

export type ReadShape<R> = R extends ShapeReader<infer T> ? T : never;

const pass = <T>(value: T): ShapeResult<T> => ({ ok: true, value });
const fail = (at: string): { readonly ok: false; readonly at: string } => ({
  ok: false,
  at,
});

export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,64}$/;
export const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{86}==$/;

/** A reader that has its rule as a JSON Schema too. */
export const described = <T>(
  read: (value: unknown, at: string) => ShapeResult<T>,
  schema: () => JsonSchema,
): ShapeReader<T> => Object.assign(read, { schema });

/** A reader without a schema stands in a shape that has to say one. */
class MissingSchemaError extends Error {}

function schemaOf(reader: ShapeReader<unknown>): JsonSchema {
  if (!reader.schema)
    throw new MissingSchemaError("A reader of this shape has no schema");
  return reader.schema();
}

const matches = <T>(
  guard: (value: unknown) => value is T,
  schema: JsonSchema = {},
): ShapeReader<T> =>
  described(
    (value, at) => (guard(value) ? pass(value) : fail(at)),
    () => schema,
  );

const plainObject: ShapeReader<Readonly<Record<string, unknown>>> = matches(
  (value): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value),
);

export const text = (pattern: RegExp): ShapeReader<string> =>
  matches(
    (value): value is string =>
      typeof value === "string" && pattern.test(value),
    { type: "string", pattern: pattern.source },
  );

export const boundedString = (min: number, max: number): ShapeReader<string> =>
  matches(
    (value): value is string =>
      typeof value === "string" && value.length >= min && value.length <= max,
    // A schema counts whole characters, and one can be two of these units.
    {
      type: "string",
      minLength: Math.ceil(min / 2),
      maxLength: max,
      description: `${min} to ${max} UTF-16 code units`,
    },
  );

export const literal = <const T extends string | number | boolean>(
  expected: T,
): ShapeReader<T> =>
  matches((value): value is T => value === expected, { const: expected });

export const oneOf = <const T extends string>(
  allowed: readonly T[],
): ShapeReader<T> =>
  matches((value): value is T => allowed.some((v) => v === value), {
    enum: allowed,
  });

export const bool: ShapeReader<boolean> = matches(
  (value): value is boolean => typeof value === "boolean",
  { type: "boolean" },
);

export const safeInt = (
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): ShapeReader<number> =>
  matches(
    (value): value is number =>
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
    { type: "integer", minimum: min, maximum: max },
  );

export const nullable = <T>(inner: ShapeReader<T>): ShapeReader<T | null> =>
  described(
    (value, at) => (value === null ? pass(null) : inner(value, at)),
    () => ({ anyOf: [schemaOf(inner), { type: "null" }] }),
  );

/** A value that one of these readers takes. */
export const either = <const R extends readonly ShapeReader<unknown>[]>(
  ...readers: R
): ShapeReader<ReadShape<R[number]>> =>
  described(
    (value, at) => {
      for (const reader of readers) {
        const read = reader(value, at);
        if (read.ok) return pass(read.value as ReadShape<R[number]>);
      }
      return fail(at);
    },
    () => ({ anyOf: readers.map(schemaOf) }),
  );

export const listOf = <T>(
  item: ShapeReader<T>,
  min = 0,
  max = 256,
): ShapeReader<readonly T[]> =>
  described(
    (value, at) => {
      if (!Array.isArray(value) || value.length < min || value.length > max)
        return fail(at);
      const out: T[] = [];
      for (const [index, entry] of value.entries()) {
        const read = item(entry, `${at}[${index}]`);
        if (!read.ok) return read;
        out.push(read.value);
      }
      return pass(out);
    },
    () => ({
      type: "array",
      items: schemaOf(item),
      minItems: min,
      maxItems: max,
    }),
  );

export const recordOf = <T>(
  keyPattern: RegExp,
  item: ShapeReader<T>,
  maxEntries = 128,
): ShapeReader<Readonly<Record<string, T>>> =>
  described(
    (value, at) => {
      const obj = plainObject(value, at);
      if (!obj.ok) return obj;
      const keys = Object.keys(obj.value);
      if (keys.length > maxEntries) return fail(at);
      const out: Record<string, T> = {};
      for (const key of keys) {
        if (!keyPattern.test(key)) return fail(`${at}.${key}`);
        const read = item(obj.value[key], `${at}.${key}`);
        if (!read.ok) return read;
        out[key] = read.value;
      }
      return pass(out);
    },
    () => ({
      type: "object",
      propertyNames: { pattern: keyPattern.source },
      additionalProperties: schemaOf(item),
      maxProperties: maxEntries,
    }),
  );

export function closed<
  R extends ShapeFields,
  O extends ShapeFields = Readonly<Record<never, never>>,
>(
  required: R,
  optional?: O,
): ShapeReader<ShapeValues<R> & Partial<ShapeValues<O>>> {
  const known = new Map(Object.entries({ ...required, ...optional }));
  return described(
    (value, at) => {
      const obj = plainObject(value, at);
      if (!obj.ok) return obj;
      const missing = Object.keys(required).find(
        (key) => !Object.hasOwn(obj.value, key),
      );
      if (missing !== undefined) return fail(`${at}.${missing}`);
      const out: Record<string, unknown> = {};
      for (const [key, given] of Object.entries(obj.value)) {
        const reader = known.get(key);
        if (!reader) return fail(`${at} (unknown key)`);
        const read = reader(given, `${at}.${key}`);
        if (!read.ok) return read;
        out[key] = read.value;
      }
      return pass(out as ShapeValues<R> & Partial<ShapeValues<O>>);
    },
    () => ({
      type: "object",
      properties: Object.fromEntries(
        [...known].map(([key, reader]) => [key, schemaOf(reader)]),
      ),
      required: Object.keys(required),
      additionalProperties: false,
    }),
  );
}
