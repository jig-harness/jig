// Scope: which pull requests have no recorded review yet.
import { sql } from "drizzle-orm/sql";
import { type Queries, readQuery, storedIdentifier } from "../connection.ts";
import type { SourceTarget } from "../source-model.ts";
import { latestGap } from "../source-reads.ts";

/** The pulls that are open, or merged since `mergedSinceMs`, of which no read
 * recorded the review in that state. An earlier release can have read the merge
 * without it. The newest merge comes first and the open ones last,
 * because their next ordinary read records it. One whose last read failed is
 * left out while its hold lasts. */
function readUnreadReviews(
  tx: Queries,
  partition: string,
  mergedSinceMs: number,
  nowMs: number,
): readonly SourceTarget[] {
  return tx
    .all<{ item: string }>(
      sql`SELECT i.item FROM source_item AS i WHERE i.p=${partition} AND i.source_kind='pull'
        AND (i.source_state='open' OR (i.source_state='merged' AND i.closed_ms>=${mergedSinceMs}))
        AND NOT EXISTS (SELECT 1 FROM observation AS o
          WHERE o.p=i.p AND o.binding=i.item AND +o.source='forge-review-page'
            AND json_extract(o.details,'$.page.state')=i.source_state)
        ORDER BY i.source_state='open',i.closed_ms DESC,i.item`,
    )
    .map(({ item }) => ({ partition, target: storedIdentifier(item) }))
    .filter((target) => {
      const gap = latestGap(tx, target);
      return !gap?.open || (gap.holdUntilAtMs ?? 0) <= nowMs;
    });
}

export function unreadReviewOperations(db: Queries) {
  return {
    unreadReviews: (partition: string, mergedSinceMs: number, nowMs: number) =>
      readQuery(() => readUnreadReviews(db, partition, mergedSinceMs, nowMs)),
  };
}
