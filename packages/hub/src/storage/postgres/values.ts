// Scope: what the Hub reads out of PostgreSQL, as its SQLite connection gives it.

/** A whole number is a bigint, and a yes or no is 1 or 0. An object or a list
 * out of a document is its text (`functions.ts`). */
function storedValue(value: unknown): unknown {
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "number" && Number.isInteger(value))
    return BigInt(value);
  if (Array.isArray(value) && value.length === 1) return value[0];
  return value;
}

export const storedRow = (
  row: Readonly<Record<string, unknown>>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name, storedValue(value)]),
  );
