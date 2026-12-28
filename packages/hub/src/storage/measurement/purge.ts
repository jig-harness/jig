// Scope: ending the measurements of one repository. The purge is recorded in
// the independent log first, and from then on nothing it covers is shown or
// stored again, also by a copy that was made before it. The rows themselves are
// removed afterwards, in ordinary decisions that replay can follow. Each purge
// keeps its own place, so the order of two of them never matters.
import { type SQL, sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import { boundaryReader } from "./boundary.ts";
import { readCharges } from "./charge-row.ts";
import {
  MEASUREMENT_PURGE,
  purgeNames,
  rememberErasedTrackerEvent,
} from "./erased.ts";
import {
  countedAt,
  countedOrder,
  countedSql,
  type Evidence,
  readEvidence,
  wrote,
} from "./model.ts";
import { recheckOldWork } from "./old-work.ts";
import { DAY_MS, dayOf } from "./periods.ts";
import { nextCounted, progressOf, store } from "./publish.ts";
import { removeCharge, removeFact } from "./retention.ts";
import { EMPTY, encodeStats } from "./stats.ts";
import { dayTotals } from "./totals.ts";

/** How many rows one decision removes, and how many it reads to find them. */
const BATCH = 100;
const PAGE = 1_000;

/** The counted time, source, event and revision of the last row that was read. */
type Position = readonly [number, string, string, number];
const START: Position = [0, "", "", 0];

interface Purge {
  readonly partition: string;
  readonly objectId: string;
  /** The stable and display aliases that the purge names. */
  readonly names: readonly string[];
  readonly throughMs: number;
  /** Where the rows are read from, `totals` while those come first, or
   * undefined before the first step. */
  readonly position: Position | "totals" | undefined;
}

/** A purge of which this partition still holds rows. */
function pendingPurge(tx: Queries, partition: string): Purge | undefined {
  const [row] = tx.all<{
    object_id: string;
    through_rev: bigint;
    position: string | null;
  }>(
    sql`SELECT a.object_id,a.through_rev,CASE WHEN e.through_ms=a.through_rev THEN e.position END AS position
      FROM (SELECT * FROM applied_purge WHERE ${MEASUREMENT_PURGE}) AS a
      LEFT JOIN measurement_erasure AS e ON e.p=${partition} AND e.object_id=a.object_id
      WHERE e.through_ms IS NOT a.through_rev OR e.position IS NOT NULL
      ORDER BY a.object_id LIMIT 1`,
  );
  return (
    row && {
      partition,
      objectId: row.object_id,
      names: purgeNames(row.object_id),
      throughMs: storedInteger(row.through_rev, "purge time", 1),
      position:
        row.position === null
          ? undefined
          : (parseStoredJson(row.position) as Position | "totals"),
    }
  );
}

/** Keep how far a purge has come. Null means that it is done. */
function savePosition(
  tx: Queries,
  { partition, objectId, throughMs }: Purge,
  position: Position | "totals" | null,
) {
  tx.run(sql`INSERT INTO measurement_erasure(p,object_id,through_ms,position)
    VALUES (${partition},${objectId},${throughMs},${position && canonicalJson(position)})
    ON CONFLICT(p,object_id) DO UPDATE SET through_ms=excluded.through_ms,position=excluded.position`);
}

/** Store the withdrawn totals of the days that are not stored yet. Without
 * them a day would look whole once the rows are gone. */
function withdrawOpenDays(
  tx: Queries,
  { partition, throughMs }: Purge,
  nowMs: number,
) {
  let at = nextCounted(tx, partition, progressOf(tx, partition).dayMs);
  while (at !== undefined && dayOf(at) <= throughMs) {
    const startMs = dayOf(at);
    for (const total of dayTotals(tx, partition, startMs).values())
      if (total.withdrawnAtMs !== null)
        store(
          tx,
          { partition, resolution: "day", startMs },
          total,
          undefined,
          nowMs,
        );
    at = nextCounted(tx, partition, startMs + DAY_MS);
  }
}

/** The rows of a table that name the repository in a list of them. */
const naming = (table: string, column: string, { partition, names }: Purge) =>
  sql`p=${partition} AND ${sql.raw(column)} IN (
    SELECT names FROM (SELECT DISTINCT ${sql.raw(column)} AS names FROM ${sql.raw(table)} WHERE p=${partition})
    WHERE EXISTS (SELECT 1 FROM json_each(names) WHERE value IN (SELECT value FROM json_each(${canonicalJson(names)}))))`;

const batchOf = (table: string, where: SQL) =>
  sql`rowid IN (SELECT rowid FROM ${sql.raw(table)} WHERE ${where} ORDER BY rowid LIMIT ${BATCH})`;

/** Withdraw every stored total that the repository had a part in. */
function withdrawTotals(tx: Queries, purge: Purge, nowMs: number) {
  const covered = sql`${naming("period_summary", "binding", purge)}
    AND start_ms<=${purge.throughMs} AND withdrawn_ms IS NULL`;
  tx.run(sql`UPDATE period_summary SET revision=revision+1,stats=${encodeStats(EMPTY)},withdrawn_ms=${nowMs}
    WHERE ${batchOf("period_summary", covered)}`);
}

/** What is left of trimmed evidence goes too. The purge itself keeps that
 * evidence from being stored again. */
function forgetTrimmed(tx: Queries, purge: Purge) {
  const covered = sql`${naming("trimmed_evidence", "boundary", purge)} AND counted_ms<=${purge.throughMs}`;
  const batch = batchOf("trimmed_evidence", covered);
  const rows = tx.all<{
    event_id: string;
  }>(sql`SELECT event_id FROM trimmed_evidence
    WHERE ${batch} AND source='tracker-history'`);
  for (const { event_id } of rows)
    rememberErasedTrackerEvent(tx, {
      partition: purge.partition,
      source: "tracker-history",
      eventId: event_id,
    });
  tx.run(sql`DELETE FROM trimmed_evidence WHERE ${batch}`);
}

function removeCharges(tx: Queries, { partition, names, throughMs }: Purge) {
  if (partition !== "work") return;
  const before = sql`occurred_ms<=${throughMs}`;
  const boundaries = boundaryReader(tx);
  const covered = [
    ...readCharges(
      tx,
      sql`${before} AND EXISTS (SELECT 1 FROM json_each(boundary) WHERE value IN (SELECT value FROM json_each(${canonicalJson(names)}))) LIMIT ${BATCH}`,
    ),
    ...readCharges(tx, sql`${before} AND boundary IS NULL`).filter((charge) =>
      boundaries.ofWork(charge).some((name) => names.includes(name)),
    ),
  ];
  for (const charge of covered) removeCharge(tx, charge);
}

const FIRST = [withdrawTotals, forgetTrimmed, removeCharges];

const positionOf = (row: Evidence): Position => [
  countedAt(row),
  row.source,
  row.eventId,
  row.revision,
];

/** Remove the next rows that the purge covers. The current report of an item
 * belongs to the source intake, and the checks of a current head decide it. */
function removeRows(tx: Queries, purge: Purge, from: Position) {
  const { partition, names, throughMs } = purge;
  const [atMs, source, eventId, revision] = from;
  const page = readEvidence(
    tx,
    sql`o.p=${partition} AND ${countedSql}>=${atMs} AND ${countedSql}<=${throughMs}
      AND (${countedSql},o.source,o.event_id,o.revision)>(${atMs},${source},${eventId},${revision})
      AND o.source NOT IN ('tracker','forge') AND NOT (o.source='ci' AND o.binding IN (
        SELECT '["commit","' || head_sha || '"]' FROM source_item WHERE p=${partition} AND head_sha IS NOT NULL))
      ${countedOrder} LIMIT ${PAGE}`,
  );
  const boundaries = boundaryReader(tx);
  const covered = page
    .filter((fact) =>
      [...boundaries.of(fact), ...(fact.boundary ?? [])].some((name) =>
        names.includes(name),
      ),
    )
    .slice(0, BATCH);
  for (const fact of covered) {
    rememberErasedTrackerEvent(tx, fact);
    removeFact(tx, fact);
  }
  if (partition === "work" && covered.length > 0) recheckOldWork(tx);
  const last = covered.length === BATCH ? covered.at(-1) : page.at(-1);
  const isDone = covered.length < BATCH && page.length < PAGE;
  savePosition(tx, purge, isDone || !last ? null : positionOf(last));
}

/** Take the next step of a purge: first the days that are not stored yet, then
 * the totals and what else names the repository, then the evidence. */
export function erasePurged(tx: Queries, partition: string, nowMs: number) {
  const purge = pendingPurge(tx, partition);
  if (!purge) return;
  if (purge.position === undefined) {
    withdrawOpenDays(tx, purge, nowMs);
    savePosition(tx, purge, "totals");
  } else if (purge.position === "totals") {
    if (!FIRST.some((step) => wrote(tx, () => step(tx, purge, nowMs))))
      savePosition(tx, purge, START);
  } else {
    removeRows(tx, purge, purge.position);
  }
}
