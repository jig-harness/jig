// Scope: reading JSON the harness did not write itself (a manifest, a record,
// a request, an agent's result) against a closed shape: an unknown key, a
// missing key or a wrong type is refused. A shape that is `open` passes over an
// unknown key. The answer names the place in the
// document, never the value found there.

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly at: string };

/** Reads one value, or says which place in the document is not as it should be. */
export type Reader<T> = (value: unknown, at: string) => Parsed<T>;

type Shape = Readonly<Record<string, Reader<unknown>>>;
type Values<S extends Shape> = {
  readonly [K in keyof S]: S[K] extends Reader<infer T> ? T : never;
};

/** What a reader reads. */
export type Read<R> = R extends Reader<infer T> ? T : never;

export type Fields = Readonly<Record<string, unknown>>;

/** A closed object's reader, with the reader of each field it takes and the names of those that may be missing. */
export type ClosedReader<T> = Reader<T> & {
  readonly fields: Shape;
  readonly optional: readonly string[];
  /** It passes over a key it does not know. */
  readonly isOpen: boolean;
};
/** A list's reader, with the reader of its entries. */
export type ListReader<T> = Reader<readonly T[]> & {
  readonly item: Reader<T>;
};

const read = <T>(value: T): Parsed<T> => ({ ok: true, value });
const wrong = (at: string): { readonly ok: false; readonly at: string } => ({
  ok: false,
  at,
});

/** A value `holds` accepts. */
export const that =
  <T>(holds: (value: unknown) => value is T): Reader<T> =>
  (value, at) =>
    holds(value) ? read(value) : wrong(at);

/** Any object: for a document whose writer may add keys at any time. */
export const fields: Reader<Fields> = that(
  (value): value is Fields =>
    typeof value === "object" && value !== null && !Array.isArray(value),
);

export const text = (pattern: RegExp): Reader<string> =>
  that(
    (value): value is string =>
      typeof value === "string" && pattern.test(value),
  );

export const literal = <const T extends string | number>(
  expected: T,
): Reader<T> => that((value): value is T => value === expected);

export const oneOf = <const T extends string>(names: readonly T[]): Reader<T> =>
  that((value): value is T => names.some((n) => n === value));

export const flag: Reader<boolean> = that(
  (value): value is boolean => typeof value === "boolean",
);

/** A whole number of at least `least` that JSON carries exactly. */
export const whole = (least: number): Reader<number> =>
  that(
    (value): value is number =>
      Number.isSafeInteger(value) && (value as number) >= least,
  );

export function listOf<T>(
  item: Reader<T>,
  least = 0,
  most = 64,
): ListReader<T> {
  const reader: Reader<readonly T[]> = (value, at) => {
    if (!Array.isArray(value) || value.length < least || value.length > most)
      return wrong(at);
    const out: T[] = [];
    for (const [index, entry] of value.entries()) {
      const one = item(entry, `${at}[${index}]`);
      if (!one.ok) return one;
      out.push(one.value);
    }
    return read(out);
  };
  return Object.assign(reader, { item });
}

/** The keys of `known` read from an object; `unknown` says what becomes of one with any other key. */
function keyed<R extends Shape, O extends Shape>(
  required: R,
  optional: O | undefined,
  unknown: "refused" | "left out",
): ClosedReader<Values<R> & Partial<Values<O>>> {
  const known: Shape = { ...required, ...optional };
  const reader: Reader<Values<R> & Partial<Values<O>>> = (value, at) => {
    const object = fields(value, at);
    if (!object.ok) return object;
    const given = object.value;
    if (
      unknown === "refused" &&
      Object.keys(given).some((key) => !Object.hasOwn(known, key))
    )
      return wrong(`${at} (an unknown key)`);
    const out: Record<string, unknown> = {};
    for (const [key, reader] of Object.entries(known)) {
      const present = Object.hasOwn(given, key);
      if (!present && Object.hasOwn(required, key))
        return wrong(`${at}.${key}`);
      if (!present) continue;
      const one = reader(given[key], `${at}.${key}`);
      if (!one.ok) return one;
      out[key] = one.value;
    }
    return read(out as Values<R> & Partial<Values<O>>);
  };
  return Object.assign(reader, {
    fields: known,
    optional: Object.keys(optional ?? {}),
    isOpen: unknown === "left out",
  });
}

/** An object with every `required` key, any `optional` one, and no other. */
export const closed = <
  R extends Shape,
  O extends Shape = Readonly<Record<never, never>>,
>(
  required: R,
  optional?: O,
): ClosedReader<Values<R> & Partial<Values<O>>> =>
  keyed(required, optional, "refused");

/** The same for a document a later writer may add keys to: one this reader does not know is left out of what it reads. */
export const open = <
  R extends Shape,
  O extends Shape = Readonly<Record<never, never>>,
>(
  required: R,
  optional?: O,
): ClosedReader<Values<R> & Partial<Values<O>>> =>
  keyed(required, optional, "left out");

/** The JSON in `body` read by `reader`; `at` names the document in the answer. */
export function parseJson<T>(
  body: string,
  reader: Reader<T>,
  at: string,
): Parsed<T> {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return wrong(
      `${at} (${error instanceof SyntaxError ? "not JSON" : "unreadable"})`,
    );
  }
  return reader(value, at);
}
