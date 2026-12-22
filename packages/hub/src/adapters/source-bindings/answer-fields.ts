// Scope: reading a value whose shape nothing has checked yet: an answer from
// the forge, or the operator's configuration.

export type Fields = Record<string, unknown>;

/** `value`'s fields when it is a JSON object, or null. */
export function fieldsOf(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}
