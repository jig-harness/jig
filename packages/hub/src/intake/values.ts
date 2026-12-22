// Scope: read single values out of a source's JSON. Each reader answers with
// the value the contract can carry or with undefined, so a caller can tell
// "the source did not say" from a value and never invents a default.

export type Json = Readonly<Record<string, unknown>>;

const STABLE_ID = /^[A-Za-z0-9._-]{1,128}$/;
const COMMIT = /^[a-f0-9]{40}$/;

/** A source's stable ID: a positive number or a short token, as text. */
export function stableId(value: unknown): string | undefined {
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  return typeof value === "string" && STABLE_ID.test(value) ? value : undefined;
}

export function commitSha(value: unknown): string | undefined {
  return typeof value === "string" && COMMIT.test(value) ? value : undefined;
}

/** A non-empty string of at most `longest` characters. A longer one is not cut. */
export function text(value: unknown, longest: number): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= longest &&
    value.isWellFormed()
    ? value
    : undefined;
}

export function count(value: unknown, largest: number): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= largest
    ? value
    : undefined;
}

/** The issue or pull request number a source shows. */
export function itemNumber(value: unknown): number | undefined {
  const number = count(value, 99_999_999);
  return number === 0 ? undefined : number;
}

/** An ISO 8601 instant in epoch milliseconds. */
export function instantMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const ms = Temporal.Instant.from(value).epochMilliseconds;
    return ms >= 0 ? ms : undefined;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** `{ [name]: value }`, or nothing when the source did not supply the value. */
export function stated<Name extends string, Value>(
  name: Name,
  value: Value | undefined,
): Partial<Record<Name, Value>> {
  return value === undefined
    ? {}
    : ({ [name]: value } as Partial<Record<Name, Value>>);
}
