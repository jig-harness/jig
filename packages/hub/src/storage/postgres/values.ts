// Scope: what the Hub stores in PostgreSQL and reads out of it, as its SQLite
// connection takes and gives it.

/** What stands in PostgreSQL for the one character that its text can't hold:
 * a code point that Unicode leaves to each program, and one more after it that
 * says what was meant. A text that has the code point of its own gets the other
 * mark, so each text comes back as it was. The escape in a document changes in
 * the same way, so a document still says the same as the value that is taken out
 * of it. */
const STAND_IN = "\uFDD0";
const NUL_MARK = "\uFDD1";
const OWN_MARK = "\uFDD2";

/** A value as PostgreSQL can hold it. */
export function heldValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  return value.replaceAll(/\0|\uFDD0|\\u(?:0000|[fF][dD]{2}0)/g, (found) => {
    if (found === "\0") return STAND_IN + NUL_MARK;
    if (found === "\\u0000") return `\\ufdd0${NUL_MARK}`;
    return found + OWN_MARK;
  });
}

const givenText = (held: string) =>
  held.replaceAll(
    /(\uFDD0|\\u[fF][dD]{2}0)([\uFDD1\uFDD2])/g,
    (_, found: string, mark: string) => {
      if (mark === OWN_MARK) return found;
      return found === STAND_IN ? "\0" : "\\u0000";
    },
  );

/** The type of a column that SQLite calls `REAL`: `float8`. */
const REAL_TYPE = 701;

/** A whole number is a bigint, and a yes or no is 1 or 0. An object or a list
 * out of a document is its text (`functions.ts`). */
function storedValue(value: unknown): unknown {
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "number" && Number.isInteger(value))
    return BigInt(value);
  const own = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return typeof own === "string" ? givenText(own) : own;
}

/** What a statement answered. The number of a `REAL` stays a number, also a
 * whole one: only the type of its column tells it from a bigint. */
export function storedAnswer(
  rows: readonly Readonly<Record<string, unknown>>[],
  columns: readonly { readonly name: string; readonly type: number }[],
): Record<string, unknown>[] {
  const reals = new Set(
    columns.filter(({ type }) => type === REAL_TYPE).map(({ name }) => name),
  );
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([name, value]) => [
        name,
        reals.has(name) ? value : storedValue(value),
      ]),
    ),
  );
}
