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

export const trustedDelta = (alias: string) =>
  sql.raw(
    `CASE WHEN json_valid(${alias}.delta) THEN json_extract(${alias}.delta,'$.trust') END`,
  );

/** Those of these targets for which a change that some event brought waits for
 * a trusted read, as `pendingSourceRefreshes` finds it. */
export const unconfirmedDeliveries = (
  db: Queries,
  partition: string,
  targets: readonly string[],
): ReadonlySet<string> =>
  new Set(
    db
      .all<{ target: string }>(
        sql`SELECT DISTINCT k.target FROM invalidation AS k
          WHERE k.p=${partition} AND k.target IN ${targets}
            AND k.watermark>COALESCE((SELECT t.watermark FROM invalidation AS t
              WHERE t.p=k.p AND t.target=k.target AND ${trustedDelta("t")}='trusted'
              ORDER BY t.watermark DESC LIMIT 1),0)
            AND json_extract(k.delta,'$.kind') IS NOT 'mergeability'`,
      )
      .map(({ target }) => target),
  );
