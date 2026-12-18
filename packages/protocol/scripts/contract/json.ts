// Scope: the JSON form of a declaration, and the deterministic text the
// generator writes from it.

export type Json = Record<string, unknown>;

/** `idToken` → `IdToken`: the name a definition's type and guard carry. */
export const pascal = (name: string): string =>
  name.charAt(0).toUpperCase() + name.slice(1);

const STRUCTURAL_MARKERS = new Set([
  "~kind",
  "~optional",
  "~readonly",
  "~unsafe",
]);

function plainProblem(value: unknown, at: string): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return undefined;
  if (typeof value === "number")
    return Number.isFinite(value) ? undefined : `${at}: ${value} is not JSON`;
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const problem = plainProblem(item, `${at}/${i}`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (typeof value !== "object")
    return `${at}: a ${typeof value} has no JSON Schema form`;
  if (Object.getOwnPropertySymbols(value).length > 0)
    return `${at}: symbol-keyed properties have no JSON Schema form`;
  // TypeBox keeps its markers in hidden properties. These describe structure
  // the JSON form already holds; any other (a codec, a refinement) carries
  // behaviour the JSON form would silently drop.
  for (const key of Object.getOwnPropertyNames(value))
    if (key.startsWith("~") && !STRUCTURAL_MARKERS.has(key))
      return `${at}: ${JSON.stringify(key)} is a TypeBox-only marker the JSON Schema cannot carry, outside the portable subset`;
  for (const [key, item] of Object.entries(value)) {
    const problem = plainProblem(item, `${at}/${key}`);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * The plain JSON Schema a declaration emits, or undefined (with the reason
 * added to `problems`) when it carries something JSON cannot hold.
 */
export function jsonForm(
  schema: unknown,
  at: string,
  problems: string[],
): Json | undefined {
  const problem = plainProblem(schema, at);
  if (problem !== undefined) {
    problems.push(problem);
    return undefined;
  }
  return JSON.parse(JSON.stringify(schema)) as Json;
}

/** JSON text with two-space indentation and a final newline. */
export const jsonText = (value: unknown): string =>
  `${JSON.stringify(value, null, 2)}\n`;
