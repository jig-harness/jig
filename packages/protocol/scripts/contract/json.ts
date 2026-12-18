// Scope: the JSON form of a declaration, and the deterministic text the
// generator writes from it.

export type Json = Record<string, unknown>;

/** The declarations cannot be generated; the message lists every reason. */
export class ContractError extends Error {
  override name = "ContractError";
}

/** `idToken` → `IdToken`: the name a definition's type and guard carry. */
export const pascal = (name: string): string =>
  name.charAt(0).toUpperCase() + name.slice(1);

const STRUCTURAL_MARKERS = new Set([
  "~kind",
  "~optional",
  "~readonly",
  "~unsafe",
]);

function scalarProblem(value: unknown, at: string): string | undefined {
  if (typeof value === "number")
    return Number.isFinite(value) ? undefined : `${at}: ${value} is not JSON`;
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return undefined;
  return `${at}: a ${typeof value} has no JSON Schema form`;
}

/** Why an object's own keys cannot be written as JSON Schema, if they cannot. */
function markerProblem(value: object, at: string): string | undefined {
  if (Object.getOwnPropertySymbols(value).length > 0)
    return `${at}: symbol-keyed properties have no JSON Schema form`;
  // TypeBox keeps its markers in hidden properties. These describe structure
  // the JSON form already holds; any other (a codec, a refinement) carries
  // behaviour the JSON form would silently drop.
  const marker = Object.getOwnPropertyNames(value).find(
    (key) => key.startsWith("~") && !STRUCTURAL_MARKERS.has(key),
  );
  return marker === undefined
    ? undefined
    : `${at}: ${JSON.stringify(marker)} is a TypeBox-only marker the JSON Schema cannot carry, outside the portable subset`;
}

function plainProblem(value: unknown, at: string): string | undefined {
  if (typeof value !== "object" || value === null)
    return scalarProblem(value, at);
  const own = Array.isArray(value) ? undefined : markerProblem(value, at);
  if (own !== undefined) return own;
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
  const copy: unknown = JSON.parse(JSON.stringify(schema));
  if (typeof copy === "object" && copy !== null && !Array.isArray(copy))
    return copy as Json;
  problems.push(`${at}: a schema must be an object`);
  return undefined;
}

/** JSON text with two-space indentation and a final newline. */
export const jsonText = (value: unknown): string =>
  `${JSON.stringify(value, null, 2)}\n`;
