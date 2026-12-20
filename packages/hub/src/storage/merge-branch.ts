import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { readMergeWishRow, type StoredMergeWish } from "./merge-wish-rows.ts";

export const unresolvedMerge = sql`(json_extract(body,'$.wish.stage')='verifying' OR
  (json_extract(body,'$.wish.stage')='needs-person' AND json_extract(body,'$.send.acknowledged') IS NULL))`;

export const mergePriority = sql`CASE json_extract(body,'$.wish.mode')
  WHEN 'when-ready' THEN 1 ELSE 0 END`;

function activeWish(nowMs: number, epoch: number) {
  return sql`(CAST(json_extract(body,'$.epoch') AS INTEGER)=${epoch}
    AND CAST(json_extract(body,'$.wish.endsAtMs') AS INTEGER)>${nowMs})`;
}

function inFlight(nowMs: number, epoch: number) {
  return sql`(${unresolvedMerge} OR (json_extract(body,'$.wish.stage')='sending'
    AND ${activeWish(nowMs, epoch)}
    AND CAST(json_extract(body,'$.send.until') AS INTEGER)>${nowMs}))`;
}

export function flightRank(nowMs: number, epoch: number) {
  return sql`CASE WHEN ${inFlight(nowMs, epoch)} THEN 0 ELSE 1 END`;
}

function branch(repoId: string, baseRef: string) {
  return sql`p='work' AND json_extract(body,'$.repoId')=${repoId}
    AND json_extract(body,'$.baseRef')=${baseRef}`;
}

export function flightIn(
  db: Queries,
  record: StoredMergeWish,
  nowMs: number,
  epoch: number,
): boolean {
  return (
    db.all(sql`SELECT 1 FROM merge_wish
    WHERE ${branch(record.repoId, record.baseRef)} AND pull_id<>${record.pullId}
    AND ${inFlight(nowMs, epoch)} LIMIT 1`).length > 0
  );
}

/** Once GitHub confirms our merge, a cached comparison to its former base
 * cannot admit another write, even if a forge read is also briefly stale. */
export function baseAdvanced(db: Queries, record: StoredMergeWish): boolean {
  return (
    db.all(sql`SELECT 1 FROM merge_wish
    WHERE ${branch(record.repoId, record.baseRef)} AND pull_id<>${record.pullId}
    AND json_extract(body,'$.wish.stage')='merged'
    AND CAST(json_extract(body,'$.wish.settledAtMs') AS INTEGER)>=${record.wish.askedAtMs}
    AND json_extract(body,'$.baseSha')=${record.baseSha} LIMIT 1`).length > 0
  );
}

/** The projection and the publisher rank the same records the same way. */
export function branchWishes(
  db: Queries,
  repoId: string,
  baseRef: string,
  nowMs: number,
  epoch: number,
) {
  const rows = db.all<{ body: string }>(sql`SELECT body FROM merge_wish
    WHERE ${branch(repoId, baseRef)} AND (${unresolvedMerge} OR (
      json_extract(body,'$.wish.stage') IN ('waiting','checking','sending')
      AND ${activeWish(nowMs, epoch)}))
    ORDER BY ${flightRank(nowMs, epoch)}, ${mergePriority},
      CAST(json_extract(body,'$.wish.askedAtMs') AS INTEGER), pull_id LIMIT 21`);
  return rows.flatMap((row) => {
    const wish = readMergeWishRow(row);
    return wish ? [wish] : [];
  });
}
