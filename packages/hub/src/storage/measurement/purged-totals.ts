// Scope: ending the totals of a purged repository. The purge itself refuses every
// period that it covers, to readers and to late evidence, so their rows go and
// leave neither the repository's name, nor its days, nor its models. No place is
// remembered: rows that a restored copy or an older Hub brings back go as well.
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "../connection.ts";
import { boundaryOf } from "./boundary.ts";
import { measurementPurges, purgeReader } from "./erased.ts";
import type { Resolution } from "./periods.ts";
import { endPurged } from "./publish.ts";

/** How many periods one decision removes. */
const BATCH = 20;

/** Each list of repositories that totals of a partition are about. The key leads
 * by it, so none of the totals in between is read. */
function* boundariesOf(tx: Queries, partition: string): Generator<string> {
  let last = "";
  for (;;) {
    const next = first<{ binding: string | null }>(
      tx,
      sql`SELECT min(binding) AS binding FROM period_summary WHERE p=${partition} AND binding>${last}`,
    )?.binding;
    if (!next) return;
    yield next;
    last = next;
  }
}

/** Remove the totals of the next periods that a purge covers. */
export function forgetPurgedTotals(
  tx: Queries,
  partition: string,
  nowMs: number,
) {
  if (measurementPurges(tx).length === 0) return;
  const purgeAt = purgeReader(tx);
  for (const boundary of boundariesOf(tx, partition)) {
    const throughMs = purgeAt(boundaryOf(boundary), 0);
    if (throughMs === undefined) continue;
    const periods = tx.all<{ resolution: Resolution; start_ms: bigint }>(
      sql`SELECT DISTINCT resolution,start_ms FROM period_summary
        WHERE p=${partition} AND binding=${boundary} AND start_ms<=${throughMs} LIMIT ${BATCH}`,
    );
    if (periods.length === 0) continue;
    for (const { resolution, start_ms } of periods) {
      const startMs = Number(start_ms);
      const measures = tx.all<{ measure: string; dimensions: string }>(
        sql`SELECT measure,min(dimensions) AS dimensions FROM period_summary WHERE p=${partition} AND binding=${boundary}
          AND resolution=${resolution} AND start_ms=${startMs}
          GROUP BY measure,CASE WHEN measure='purged' THEN dimensions END`,
      );
      for (const total of measures)
        endPurged(
          tx,
          { partition, resolution, startMs },
          { ...total, boundary },
          nowMs,
        );
      tx.run(sql`DELETE FROM period_summary WHERE p=${partition} AND binding=${boundary}
        AND resolution=${resolution} AND start_ms=${startMs}`);
    }
    return;
  }
}
