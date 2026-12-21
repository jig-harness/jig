// Scope: readers for closed JSON shapes, which the signed files and messages of
// a rolling upgrade are made of. Imports nothing, so a browser can use them.

type ShapeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly at: string };

export type ShapeReader<T> = (value: unknown, at: string) => ShapeResult<T>;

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

const matches =
  <T>(guard: (value: unknown) => value is T): ShapeReader<T> =>
  (value, at) =>
    guard(value) ? pass(value) : fail(at);

const plainObject: ShapeReader<Readonly<Record<string, unknown>>> = matches(
  (value): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value),
);

export const text = (pattern: RegExp): ShapeReader<string> =>
  matches(
    (value): value is string =>
      typeof value === "string" && pattern.test(value),
  );

export const boundedString = (min: number, max: number): ShapeReader<string> =>
  matches(
    (value): value is string =>
      typeof value === "string" && value.length >= min && value.length <= max,
  );

export const literal = <const T extends string | number | boolean>(
  expected: T,
): ShapeReader<T> => matches((value): value is T => value === expected);

export const oneOf = <const T extends string>(
  allowed: readonly T[],
): ShapeReader<T> =>
  matches((value): value is T => allowed.some((v) => v === value));

export const bool: ShapeReader<boolean> = matches(
  (value): value is boolean => typeof value === "boolean",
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
  );

export const nullable =
  <T>(inner: ShapeReader<T>): ShapeReader<T | null> =>
  (value, at) =>
    value === null ? pass(null) : inner(value, at);

export const unionOf =
  <A, B>(first: ShapeReader<A>, second: ShapeReader<B>): ShapeReader<A | B> =>
  (value, at) => {
    const left = first(value, at);
    return left.ok ? left : second(value, at);
  };

export const listOf =
  <T>(item: ShapeReader<T>, min = 0, max = 256): ShapeReader<readonly T[]> =>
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
  };

export const recordOf =
  <T>(
    keyPattern: RegExp,
    item: ShapeReader<T>,
    maxEntries = 128,
  ): ShapeReader<Readonly<Record<string, T>>> =>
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
  };

export function closed<
  R extends ShapeFields,
  O extends ShapeFields = Readonly<Record<never, never>>,
>(
  required: R,
  optional?: O,
): ShapeReader<ShapeValues<R> & Partial<ShapeValues<O>>> {
  const known = new Map(Object.entries({ ...required, ...optional }));
  return (value, at) => {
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
  };
}
