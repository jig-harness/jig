// Scope: ending the measurements of one repository. The purge is recorded in
// the independent log first, and from then on nothing it covers is shown or
// stored again, also by a copy that was made before it. The rows themselves are
// removed afterwards, in ordinary decisions that replay can follow.
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { type Boundary, boundaryOf, boundaryReader } from "./boundary.ts";
import { readCharges } from "./charge-row.ts";
import { isPurged, PURGED_OBJECT } from "./erased.ts";
import { countedAt, countedSql, readEvidence } from "./model.ts";
import { progressOf, saveProgress } from "./publish.ts";
import { removeCharge, removeFact } from "./retention.ts";
import { EMPTY, encodeStats } from "./stats.ts";

const BATCH = 100;

/** The time of the newest purge whose rows are still here. */
function pendingPurge(tx: Queries, erasedMs: number): number | undefined {
  const [row] = tx.all<{ at: bigint | null }>(
    sql`SELECT max(through_rev) AS at FROM applied_purge
      WHERE substr(object_id,1,${PURGED_OBJECT.length})=${PURGED_OBJECT} AND through_rev>${erasedMs}`,
  );
  return row?.at == null ? undefined : storedInteger(row.at, "purge time", 1);
}

/** Withdraw every total that a purged repository had a part in. */
function withdrawTotals(
  tx: Queries,
  partition: string,
  nowMs: number,
  covers: (boundary: Boundary, atMs: number) => boolean,
) {
  const held = tx.all<{ binding: string; start_ms: bigint }>(
    sql`SELECT DISTINCT binding,start_ms FROM period_summary WHERE p=${partition} AND withdrawn_ms IS NULL`,
  );
  for (const { binding, start_ms } of held)
    if (covers(boundaryOf(binding), Number(start_ms)))
      tx.run(sql`UPDATE period_summary SET revision=revision+1,stats=${encodeStats(EMPTY)},withdrawn_ms=${nowMs}
        WHERE p=${partition} AND binding=${binding} AND start_ms=${start_ms} AND withdrawn_ms IS NULL`);
}

/** What is left of trimmed evidence goes too. The purge itself keeps that
 * evidence from being stored again. */
function forgetTrimmed(
  tx: Queries,
  partition: string,
  covers: (boundary: Boundary, atMs: number) => boolean,
) {
  const held = tx.all<{ boundary: string; counted_ms: bigint }>(
    sql`SELECT DISTINCT boundary,counted_ms FROM trimmed_evidence WHERE p=${partition}`,
  );
  for (const { boundary, counted_ms } of held)
    if (covers(boundaryOf(boundary), Number(counted_ms)))
      tx.run(sql`DELETE FROM trimmed_evidence
        WHERE p=${partition} AND boundary=${boundary} AND counted_ms=${counted_ms}`);
}

/** Remove one batch of purged evidence, and the totals and cached answers that
 * rest on it. The current report of an item belongs to the source intake. */
export function erasePurged(tx: Queries, partition: string, nowMs: number) {
  const progress = progressOf(tx, partition);
  const throughMs = pendingPurge(tx, progress.erasedMs);
  if (throughMs === undefined) return;
  const covers = (boundary: Boundary, atMs: number) =>
    isPurged(tx, boundary, atMs);
  const boundaries = boundaryReader(tx);
  const evidence = readEvidence(
    tx,
    sql`o.p=${partition} AND ${countedSql}<=${throughMs} AND o.source NOT IN ('tracker','forge')
      AND NOT (o.source='ci' AND o.binding IN (
        SELECT '["commit","' || head_sha || '"]' FROM source_item WHERE p=${partition} AND head_sha IS NOT NULL))`,
  ).filter((fact) => covers(boundaries.of(fact), countedAt(fact)));
  for (const fact of evidence.slice(0, BATCH)) removeFact(tx, fact);
  if (evidence.length > BATCH) return;
  if (partition === "work")
    for (const charge of readCharges(tx, sql`occurred_ms<=${throughMs}`))
      if (covers(boundaries.ofWork(charge.workId), charge.occurredAtMs))
        removeCharge(tx, charge);
  withdrawTotals(tx, partition, nowMs, covers);
  forgetTrimmed(tx, partition, covers);
  for (const table of ["query_row", "query_snapshot"])
    tx.run(sql`DELETE FROM ${sql.raw(table)} WHERE p=${partition}`);
  saveProgress(tx, partition, { ...progress, erasedMs: throughMs });
}
