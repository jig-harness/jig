// Scope: the lineage that trimmed evidence keeps. What is left of a run or a
// claim names its run, the run above it, and whether its figures held those of
// the runs below. A relative reported after it was trimmed can then be told
// apart: the day of the trimmed one is withdrawn instead of counting the same
// figure twice. Rows trimmed before the Hub kept lineage withdraw their days
// once.
import { type SQL, sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import { type Evidence, type Fields, fields } from "./model.ts";
import type { countedFor } from "./other-report.ts";
import { dayOf, horizons, monthOf } from "./periods.ts";
import { evidenceChanged, progressOf, settleMonth } from "./publish.ts";

/** How many unlinked rows one decision settles. */
const BATCH = 100;

/** What is left of a report whose own day has expired, while the other report
 * of its attempt stays. It tells that one what it counted, and its own event
 * which run it named. No walk over the lineage finds it, as if it were gone. */
export const expiredLineage = (run: unknown, countedFor: unknown = []) =>
  canonicalJson({ expired: { run: run ?? null }, countedFor });

/** The lineage of a trimmed row: `{}` when it names no run and counted nothing
 * for another report. */
export function lineageOf(
  {
    partition,
    runId,
    parentRunId,
    details,
  }: Pick<Evidence, "partition" | "runId" | "parentRunId" | "details">,
  counted: ReturnType<typeof countedFor>,
) {
  if (partition !== "work") return "{}";
  const holds = fields(details.run)?.includesChildren === true;
  return canonicalJson({
    ...(runId === null ? {} : { run: runId }),
    ...(parentRunId === null ? {} : { parent: parentRunId }),
    ...(holds ? { includesChildren: true } : {}),
    ...(counted.length === 0 ? {} : { countedFor: counted }),
  });
}

/** Lineage that a row trimmed before the Hub kept it gets once its days are
 * withdrawn. */
const UNKNOWN = canonicalJson({ unknown: true });

/** Where a trimmed run or claim was counted: its day and its boundary. */
function relatives(tx: Queries, where: SQL) {
  return tx
    .all<{ counted_ms: bigint; boundary: string }>(
      sql`SELECT counted_ms,boundary FROM trimmed_evidence AS t
        WHERE t.p='work' AND t.kind IN ('run','claim') AND ${where}`,
    )
    .map((row) => ({
      atMs: storedInteger(row.counted_ms, "trimmed_evidence.counted_ms"),
      boundary: row.boundary,
    }));
}

/** The trimmed evidence of the runs above a run whose report, stored or
 * trimmed, held the figures of the runs below. The whole line up is read in
 * one query, through stored and trimmed links alike. */
function trimmedAbove(tx: Queries, parentRunId: string | null) {
  if (parentRunId === null) return [];
  return relatives(
    tx,
    sql`json_extract(t.lineage,'$.run') IN (
      WITH RECURSIVE above(run) AS (
        VALUES(${parentRunId})
        UNION SELECT o.parent_id FROM above JOIN observation AS o ON o.p='work' AND o.run_id=above.run
          WHERE o.parent_id IS NOT NULL
        UNION SELECT json_extract(n.lineage,'$.parent') FROM above JOIN trimmed_evidence AS n
          ON n.p='work' AND json_extract(n.lineage,'$.run')=above.run
          WHERE json_extract(n.lineage,'$.parent') IS NOT NULL)
      SELECT run FROM above WHERE EXISTS (SELECT 1 FROM observation AS o WHERE o.p='work'
          AND o.run_id=above.run AND substr(o.event_id,1,10)='["result",'
          AND json_extract(o.details,'$.run.includesChildren')=1)
        OR EXISTS (SELECT 1 FROM trimmed_evidence AS h WHERE h.p='work'
          AND json_extract(h.lineage,'$.run')=above.run
          AND json_extract(h.lineage,'$.includesChildren')=1))`,
  );
}

/** The trimmed evidence of every run below this one, through stored and
 * trimmed links alike. */
function trimmedBelow(tx: Queries, runId: string) {
  return relatives(
    tx,
    sql`json_extract(t.lineage,'$.run') IN (
      WITH RECURSIVE below(run) AS (
        VALUES(${runId})
        UNION SELECT o.run_id FROM below JOIN observation AS o ON o.p='work' AND o.parent_id=below.run
          WHERE o.run_id IS NOT NULL
        UNION SELECT json_extract(n.lineage,'$.run') FROM below JOIN trimmed_evidence AS n
          ON n.p='work' AND json_extract(n.lineage,'$.parent')=below.run
          WHERE json_extract(n.lineage,'$.run') IS NOT NULL)
      SELECT run FROM below WHERE run<>${runId})`,
  );
}

/** The days of trimmed runs and claims that a newly stored report of a run is
 * related to: those above that held its figures, and those below when it holds
 * theirs. Each of them counted what this report counts now. */
export function trimmedRelativesOf(
  tx: Queries,
  { runId, parentRunId }: { runId: string | null; parentRunId: string | null },
  holds: boolean,
) {
  return [
    ...trimmedAbove(tx, parentRunId),
    ...(holds && runId !== null ? trimmedBelow(tx, runId) : []),
  ];
}

/** The days of trimmed claims of one charge, whoever reported them. */
export function trimmedClaimsOf(
  tx: Queries,
  { provider, accountId, chargeId }: Fields,
) {
  const key = canonicalJson(["charge", provider, accountId, chargeId]);
  const stem = key.slice(0, -1);
  return relatives(
    tx,
    sql`t.kind='claim' AND t.event_id>=${`${stem},`} AND t.event_id<${`${stem}-`}`,
  );
}

/** Withdraw the run and claim totals of days whose trimmed evidence lost its
 * lineage, one batch at a time, and mark that evidence as settled. */
export function withdrawUnlinked(
  tx: Queries,
  partition: string,
  nowMs: number,
) {
  const rows = tx.all<{
    rowid: bigint;
    kind: string;
    counted_ms: bigint;
    boundary: string;
  }>(
    sql`SELECT rowid,kind,counted_ms,boundary FROM trimmed_evidence
      WHERE p=${partition} AND lineage IS NULL LIMIT ${BATCH}`,
  );
  if (rows.length === 0) return;
  const changes = rows
    .filter(({ kind }) => kind === "run" || kind === "claim")
    .map(({ counted_ms, boundary }) => ({
      atMs: storedInteger(counted_ms, "trimmed_evidence.counted_ms"),
      boundary,
    }));
  const kinds = new Set(["run", "claim"] as const);
  if (changes.length > 0)
    evidenceChanged(tx, partition, [...kinds], changes, nowMs);
  // A day past its time leaves no total to withdraw, but its month may still
  // hold the figure.
  const { dailyMs, monthlyMs } = horizons(nowMs);
  const { monthMs } = progressOf(tx, partition);
  const old = changes.filter(({ atMs }) => dayOf(atMs) < dailyMs);
  for (const [month, held] of Map.groupBy(old, ({ atMs }) => monthOf(atMs)))
    if (month >= monthlyMs && month < monthMs)
      settleMonth(tx, partition, month, nowMs, {
        kinds,
        boundaries: new Set(held.map(({ boundary }) => boundary)),
      });
  tx.run(sql`UPDATE trimmed_evidence SET lineage=${UNKNOWN}
    WHERE rowid IN (SELECT value FROM json_each(${JSON.stringify(rows.map(({ rowid }) => Number(rowid)))}))`);
}
