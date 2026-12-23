import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import type { SourceTarget } from "./source-model.ts";

/** The target's newest watermark, or 0 when nothing was ever recorded. */
export function latestWatermark(
  db: Queries,
  { partition, target }: SourceTarget,
): number {
  const fence = first<{ latest: bigint }>(
    db,
    sql`SELECT latest FROM source_fence WHERE p=${partition} AND target=${target}`,
  );
  return fence ? storedInteger(fence.latest, "source_fence.latest", 1) : 0;
}

export function addInvalidation(
  tx: Queries,
  partition: string,
  target: string,
  delta: string,
) {
  const previous = latestWatermark(tx, { partition, target });
  const watermark = storedInteger(previous + 1, "next source watermark", 1);
  tx.run(sql`INSERT INTO source_fence (p,target,latest) VALUES (${partition},${target},${watermark})
    ON CONFLICT(p,target) DO UPDATE SET latest=excluded.latest`);
  tx.run(
    sql`INSERT INTO invalidation (p,target,watermark,delta) VALUES (${partition},${target},${watermark},${delta})`,
  );
}
