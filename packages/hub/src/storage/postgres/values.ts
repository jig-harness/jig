// Scope: what the Hub stores in PostgreSQL and reads out of it, as its SQLite
// connection takes and gives it.
import { PostgresFailure } from "./failure.ts";

/** What stands in PostgreSQL for the one character that its text can't hold:
 * a code point that Unicode leaves to each program and that no text exchanges.
 * Both ways of writing it change, so that a document still says the same as the
 * value that was taken out of it. */
const NUL = "\uFDD0";
const NUL_ESCAPE = "\\ufdd0";

/** A value as PostgreSQL can hold it. */
export function heldValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (value.includes(NUL) || value.includes(NUL_ESCAPE))
    throw new PostgresFailure(
      // The server's own code for a character that it can't hold.
      "22021",
      "a text with the character that stands for NUL",
    );
  return value.replaceAll("\0", NUL).replaceAll("\\u0000", NUL_ESCAPE);
}

const givenText = (held: string) =>
  held.replaceAll(NUL, "\0").replaceAll(NUL_ESCAPE, "\\u0000");

/** A whole number is a bigint, and a yes or no is 1 or 0. An object or a list
 * out of a document is its text (`functions.ts`). */
function storedValue(value: unknown): unknown {
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "number" && Number.isInteger(value))
    return BigInt(value);
  const own = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return typeof own === "string" ? givenText(own) : own;
}

export const storedRow = (
  row: Readonly<Record<string, unknown>>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name, storedValue(value)]),
  );
