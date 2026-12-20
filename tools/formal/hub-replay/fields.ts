// The fields inside a facet that a layer cannot show. A layer declares each
// one with the reason; a declared field is left out of both sides of the
// comparison and printed in the report. A field that is neither observed nor
// declared is a failure, and so is a declared field the layer does show.

import { isRecord } from "../../../lib/record.ts";
import type { Facet, Facets, Observed } from "./compare.ts";

/** One field a layer does not store or cannot be read for. The path names keys
    only; it applies to every entry of an array on the way. */
export interface FieldGap {
  facet: Facet;
  field: string;
  reason: string;
}

/** How a layer's records are read as the model's where they are kept another
    way. A projection is compared like any other field. */
export interface Projection {
  facets: readonly Facet[];
  field: string;
  reason: string;
}

function omit(value: unknown, path: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((entry) => omit(entry, path));
  if (!isRecord(value)) return value;
  const [head, ...rest] = path;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => {
      if (key !== head) return [[key, entry]];
      return rest.length > 0 ? [[key, omit(entry, rest)]] : [];
    }),
  );
}

function shows(value: unknown, path: readonly string[]): boolean {
  if (Array.isArray(value)) return value.some((entry) => shows(entry, path));
  const [head, ...rest] = path;
  if (!isRecord(value) || head === undefined || !(head in value)) return false;
  return rest.length === 0 || shows(value[head], rest);
}

/** The facets without the declared fields. */
export function withoutFields<T extends Partial<Facets> | Observed>(
  facets: T,
  gaps: readonly FieldGap[],
): T {
  const out: Record<string, unknown> = { ...facets };
  for (const { facet, field } of gaps)
    if (out[facet] !== undefined)
      out[facet] = omit(out[facet], field.split("."));
  return out as T;
}

function missing(expected: unknown, observed: unknown, path: string): string[] {
  if (Array.isArray(expected) && Array.isArray(observed))
    return expected
      .slice(0, observed.length)
      .flatMap((entry, i) => missing(entry, observed[i], path));
  if (!isRecord(expected) || !isRecord(observed)) return [];
  return Object.entries(expected).flatMap(([key, entry]) => {
    const at = path === "" ? key : `${path}.${key}`;
    return key in observed ? missing(entry, observed[key], at) : [at];
  });
}

const RECORD_FACETS = ["state", "durable", "effects"] as const;

/** What is wrong with the fields a layer observed at one step. */
export function fieldProblems(
  expected: Partial<Facets>,
  observed: Observed,
  gaps: readonly FieldGap[],
): string[] {
  const wanted = withoutFields(expected, gaps);
  const unseen = RECORD_FACETS.flatMap((facet) =>
    observed[facet] === undefined
      ? []
      : missing(wanted[facet], observed[facet], "").map(
          (field) =>
            `did not observe the ${facet} field ${field} and does not declare it`,
        ),
  );
  const stale = gaps
    .filter((gap) => shows(observed[gap.facet], gap.field.split(".")))
    .map(
      (gap) =>
        `declares the ${gap.facet} field ${gap.field} unreadable, yet shows it`,
    );
  return [...new Set([...unseen, ...stale])];
}
