// Scope: a closed pull request whose newest read is stored but not carried over
// to the work partition yet. Until it is, a retry or a dispatch still counts
// that pull request as in the way.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { linkedPullsInTheWay } from "./linked-pulls.ts";
import { publishedPulls } from "./retry.ts";
import { hasRetrySlot } from "./retry-slot.ts";
import { latestWatermark, trustedDelta } from "./source-fence.ts";
import type { SourceTarget } from "./source-model.ts";
import { latestGap } from "./source-reads.ts";
import type { SourcePosition } from "./source.ts";

/** What a person asked for. Only a granted retry goes past the Hub's own
 * earlier pull request, so a dispatch without one has nothing to wait for. */
export type StartOfWork = "retry" | "dispatch";

/** The first write that still has to carry this pull request over, when its
 * newest change is a trusted read that found it closed. One that changed since
 * must be read again, which carrying it over does not replace. */
function closedStep(
  tx: Queries,
  { partition, target }: SourceTarget,
): SourcePosition | undefined {
  const next = first<{ watermark: bigint }>(
    tx,
    sql`SELECT k.watermark FROM invalidation AS k
      JOIN source_item AS i ON i.p=k.p AND i.item=k.target
      WHERE k.p=${partition} AND k.target=${target} AND k.applied_ms IS NULL
        AND i.source_kind='pull' AND i.source_state='closed'
      ORDER BY k.watermark LIMIT 1`,
  );
  if (!next) return undefined;
  const latest = latestWatermark(tx, { partition, target });
  const isRead = first(
    tx,
    sql`SELECT 1 FROM invalidation AS k WHERE k.p=${partition} AND k.target=${target}
      AND k.watermark=${latest} AND ${trustedDelta("k")}='trusted'`,
  );
  if (!isRead || latestGap(tx, { partition, target })?.open) return undefined;
  const watermark = storedInteger(next.watermark, "invalidation.watermark", 1);
  return { partition, target, watermark };
}

/** The next write that carries a closed pull request of this work over, or
 * undefined when none is left. */
export function closedPullStep(
  tx: Queries,
  workId: string,
  start: StartOfWork,
): SourcePosition | undefined {
  const own =
    start === "retry" || hasRetrySlot(tx, workId)
      ? publishedPulls(tx, workId)
      : [];
  for (const pull of [...own, ...linkedPullsInTheWay(tx, workId)]) {
    const step = pull && closedStep(tx, pull);
    if (step) return step;
  }
  return undefined;
}
