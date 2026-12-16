/**
 * The legs of a GitHub Actions job: one run of it for each combination of its
 * matrix's values. Which legs there are decides whether a step that only some
 * of them reach runs all of a suite, and which job records a whole run has to
 * have.
 */
import { isRecord } from "../../../lib/record.ts";
import type { Matrix } from "../../../scripts/area-validation.ts";

/** The matrix values of one leg by key. */
export type Leg = Readonly<Record<string, string>>;

/** The legs of a job: `routed` when the router gives them, null when its matrix has a form that is not read here. A job without a matrix has one leg without values. */
export type Legs = "routed" | readonly Leg[] | null;

/** GitHub makes no more legs than this of one matrix. */
const MOST_LEGS = 256;

/** The value of `leg` under `key`; an empty text for none, as GitHub has it. */
export const legValue = (leg: Leg, key: string): string =>
  Object.hasOwn(leg, key) ? (leg[key] ?? "") : "";

/** Whether `values` are written out in the workflow. */
const areFixed = (values: unknown): values is unknown[] =>
  Array.isArray(values) &&
  values.length > 0 &&
  values.every(
    (value) =>
      ["string", "number", "boolean"].includes(typeof value) &&
      !String(value).includes("${{"),
  );

/** Every leg of a matrix that is written out; null for one with legs added, taken out or computed. */
export function legsOf(matrix: unknown): Leg[] | null {
  if (matrix === undefined) return [{}];
  if (!isRecord(matrix) || "include" in matrix || "exclude" in matrix)
    return null;
  let legs: Leg[] = [{}];
  for (const [key, values] of Object.entries(matrix)) {
    if (!areFixed(values)) return null;
    legs = legs.flatMap((leg) =>
      values.map((value) => ({ ...leg, [key]: String(value) })),
    );
    if (legs.length > MOST_LEGS) return null;
  }
  return legs;
}

/** The legs a job has in a run of the change that `matrix` was worked out for. */
export const legsIn = (
  legs: Legs,
  { include }: Matrix,
): readonly Leg[] | null =>
  legs === "routed" ? include.map((leg) => ({ ...leg })) : legs;

/** An expression of a job's name: one matrix value, or one with text around it that is left out with it. */
const NAME_VALUE =
  /\$\{\{\s*(?:matrix\.([\w-]+)|matrix\.([\w-]+)\s*&&\s*format\('([^'{}]*)\{0\}([^'{}]*)',\s*matrix\.\2\)\s*\|\|\s*'')\s*\}\}/g;

/** The name GitHub shows for `leg` of the job `id`; null when its template holds another expression. */
function legName(id: string, template: string | null, leg: Leg): string | null {
  if (template === null) {
    const values = Object.values(leg);
    return values.length === 0 ? id : `${id} (${values.join(", ")})`;
  }
  const name = template.replace(
    NAME_VALUE,
    (_, key?: string, option = "", before = "", after = "") => {
      if (key !== undefined) return legValue(leg, key);
      const value = legValue(leg, option);
      return value === "" ? "" : `${before}${value}${after}`;
    },
  );
  return name.includes("${{") ? null : name;
}

/** The names GitHub shows for all `legs` of the job `id`; null when one is not known, or the legs are not. */
export function legNames(
  id: string,
  template: string | null,
  legs: readonly Leg[] | null,
): string[] | null {
  const names = legs?.flatMap((leg) => legName(id, template, leg) ?? []);
  return names === undefined || names.length !== legs?.length ? null : names;
}

/** The fixed parts of the name GitHub shows for the job `id`: the text around the expressions of its own, or its id with a leg's values after it. */
export function nameParts(
  id: string,
  template: string | null,
  hasMatrix: boolean,
): string[] {
  if (template !== null) return template.split(/\$\{\{[\s\S]*?\}\}/);
  return hasMatrix ? [id, ""] : [id];
}
