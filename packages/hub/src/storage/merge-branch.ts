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

export function inFlight(nowMs: number, epoch: number) {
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
export function baseAdvanced(
  db: Queries,
  repoId: string,
  baseRef: string | undefined,
  baseSha: string | undefined,
): boolean {
  if (!baseRef || !baseSha) return false;
  return (
    db.all(sql`SELECT 1 FROM merge_wish
    WHERE ${branch(repoId, baseRef)}
    AND json_extract(body,'$.wish.stage')='merged'
    AND json_extract(body,'$.baseSha')=${baseSha} LIMIT 1`).length > 0
  );
}

type QueueRow = {
  readonly body: string;
  readonly flight: number;
  readonly priority: number;
  readonly asked: number;
  readonly pull_id: string;
};

const QUEUE_PAGE = 32;

/** The projection and the publisher rank the same records the same way. */
export function* branchWishes(
  db: Queries,
  repoId: string,
  baseRef: string,
  nowMs: number,
  epoch: number,
) {
  let after: QueueRow | undefined;
  for (;;) {
    const next = after
      ? sql`WHERE (flight, priority, asked, pull_id)>
          (${after.flight}, ${after.priority}, ${after.asked}, ${after.pull_id})`
      : sql``;
    const rows = db.all<QueueRow>(sql`WITH queue AS (
      SELECT body, pull_id, ${flightRank(nowMs, epoch)} AS flight,
        ${mergePriority} AS priority, CAST(json_extract(body,'$.wish.askedAtMs') AS INTEGER) AS asked
      FROM merge_wish WHERE ${branch(repoId, baseRef)} AND (${unresolvedMerge} OR (
        json_extract(body,'$.wish.stage') IN ('waiting','checking','sending')
        AND ${activeWish(nowMs, epoch)}))
      )
      SELECT * FROM queue ${next}
      ORDER BY flight, priority, asked, pull_id LIMIT ${QUEUE_PAGE}`);
    for (const row of rows) {
      const wish = readMergeWishRow(row);
      if (wish) yield wish;
    }
    if (rows.length < QUEUE_PAGE) return;
    after = rows.at(-1);
  }
}
