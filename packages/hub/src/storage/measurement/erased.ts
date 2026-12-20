// Scope: which measurements a purge has ended. A purge names one repository and
// a time, and stands in the independent log, so a restored copy knows it too.
import type { Queries } from "../connection.ts";
import { purgedThrough } from "../purged.ts";
import type { Boundary } from "./boundary.ts";

export const PURGED_OBJECT = "measurement:";

/** The purge that covers a fact, or the start of a period, at this time: the
 * last time whose measurements it ended. Undefined when none does. */
export function purgeOf(
  tx: Queries,
  boundary: Boundary,
  atMs: number,
): number | undefined {
  const through = Math.max(
    0,
    ...boundary.map((name) => purgedThrough(tx, `${PURGED_OBJECT}${name}`)),
  );
  return through > 0 && atMs <= through ? through : undefined;
}

export const isPurged = (tx: Queries, boundary: Boundary, atMs: number) =>
  purgeOf(tx, boundary, atMs) !== undefined;
