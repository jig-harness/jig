// Scope: the lineage that trimmed evidence keeps. What is left of a run or a
// claim names its run, the run above it, and whether its figures held those of
// the runs below. A relative reported after it was trimmed can then be told
// apart: the day of the trimmed one is withdrawn instead of counting the same
// figure twice. Rows trimmed before the Hub kept lineage withdraw their days
// once.
import { type SQL, sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import {
  type Evidence,
  type Fields,
  fields,
  newestSql,
  readEvidence,
} from "./model.ts";
import { evidenceChanged } from "./publish.ts";

/** How many unlinked rows one decision settles. */
const BATCH = 100;

/** The lineage of a trimmed row: `{}` when it names no run. */
export function lineageOf({
  partition,
  runId,
  parentRunId,
  details,
}: Pick<Evidence, "partition" | "runId" | "parentRunId" | "details">) {
  if (partition !== "work") return "{}";
  const holds = fields(details.run)?.includesChildren === true;
  return canonicalJson({
    ...(runId === null ? {} : { run: runId }),
    ...(parentRunId === null ? {} : { parent: parentRunId }),
    ...(holds ? { includesChildren: true } : {}),
  });
}

/** Lineage that a row trimmed before the Hub kept it gets once its days are
 * withdrawn. */
const UNKNOWN = canonicalJson({ unknown: true });

interface TrimmedRelative {
  readonly atMs: number;
  readonly boundary: string;
  readonly parent: string | null;
  readonly includesChildren: boolean;
}

function relatives(tx: Queries, where: SQL) {
  return tx
    .all<{
      counted_ms: bigint;
      boundary: string;
      parent: string | null;
      holds: bigint | null;
    }>(
      sql`SELECT counted_ms,boundary,json_extract(lineage,'$.parent') AS parent,
          json_extract(lineage,'$.includesChildren') AS holds
        FROM trimmed_evidence AS t WHERE t.p='work' AND t.kind IN ('run','claim') AND ${where}`,
    )
    .map(
      (row): TrimmedRelative => ({
        atMs: storedInteger(row.counted_ms, "trimmed_evidence.counted_ms"),
        boundary: row.boundary,
        parent: row.parent,
        includesChildren: row.holds === 1n,
      }),
    );
}

const trimmedOfRun = (tx: Queries, runId: string) =>
  relatives(tx, sql`json_extract(t.lineage,'$.run')=${runId}`);

const place = ({ atMs, boundary }: TrimmedRelative) => ({ atMs, boundary });

/** The trimmed runs above a run whose figures held it, up to the first stored
 * report that holds it: that one counts it, and nothing above it adds more. */
function trimmedAbove(tx: Queries, parentRunId: string | null) {
  const found: TrimmedRelative[] = [];
  const seen = new Set<string>();
  for (let above = parentRunId; above !== null && !seen.has(above); ) {
    seen.add(above);
    const stored = readEvidence(
      tx,
      sql`o.p='work' AND o.run_id=${above} AND substr(o.event_id,1,10)='["result",' AND ${newestSql}`,
    );
    if (
      stored.some(
        ({ details }) => fields(details.run)?.includesChildren === true,
      )
    )
      break;
    const trimmed = trimmedOfRun(tx, above);
    if (trimmed.some(({ includesChildren }) => includesChildren))
      found.push(...trimmed);
    above =
      stored[0]?.parentRunId ??
      trimmed.find(({ parent }) => parent !== null)?.parent ??
      null;
  }
  return found;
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
  ].map(place);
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
  ).map(place);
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
  if (changes.length > 0)
    evidenceChanged(tx, partition, ["run", "claim"], changes, nowMs);
  tx.run(sql`UPDATE trimmed_evidence SET lineage=${UNKNOWN}
    WHERE rowid IN (SELECT value FROM json_each(${JSON.stringify(rows.map(({ rowid }) => Number(rowid)))}))`);
}
