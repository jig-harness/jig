// Scope: which work runs and where work stands in the queue, read for the whole
// list at once, so that a page can be chosen before any item is loaded.
import { sql } from "drizzle-orm/sql";
import { isForLists, jsonIn, type Queries } from "./connection.ts";

/** The work IDs with an open attempt whose lease is live. */
export const runningWork = (db: Queries, nowMs: number): readonly string[] =>
  db
    .all<{ work_id: string }>(
      sql`SELECT DISTINCT work_id FROM attempt
        WHERE p='work' AND terminal IS NULL AND expires_ms>${nowMs}
        ORDER BY work_id`,
    )
    .map(({ work_id }) => work_id);

/** The place in the queue of all work that has one. */
export const pickupPositions = (db: Queries): ReadonlyMap<string, number> =>
  new Map(
    db
      .all<{ work_id: string; position: bigint }>(
        sql`SELECT work_id,json_extract(${jsonIn(isForLists(db), sql`eligibility`)},'$.pickupPosition') AS position
          FROM work_order WHERE p='work'
            AND json_type(${jsonIn(isForLists(db), sql`eligibility`)},'$.pickupPosition')='integer'`,
      )
      .map(({ work_id, position }) => [work_id, Number(position)]),
  );
