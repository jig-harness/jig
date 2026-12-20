// Scope: how far a purge of one object reaches. Purges stand in the independent
// recovery log and are applied before a Hub serves, so a restored copy knows
// each of them as well.
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";

/** The last revision that is purged of an object, or 0 when none is. */
export function purgedThrough(tx: Queries, objectId: string) {
  return Number(
    first<{ through_rev: bigint }>(
      tx,
      sql`SELECT through_rev FROM applied_purge WHERE object_id=${objectId}`,
    )?.through_rev ?? 0n,
  );
}
