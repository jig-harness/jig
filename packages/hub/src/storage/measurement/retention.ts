// Scope: ending the life of measurements. Evidence goes 28 days after the end
// of its UTC day, and only when the totals of that day are stored. What is left
// of it is enough to know it again. Some evidence stays longer, because later
// reads are compared with it or later facts rest on it.
import { type SQL, sql } from "drizzle-orm/sql";
import { trimApprovalReceipts } from "../approval-receipt.ts";
import type { Queries } from "../connection.ts";

import {
  type BoundaryReader,
  boundaryKey,
  boundaryReader,
} from "./boundary.ts";
import { chargeKey, readCharges, type StoredCharge } from "./charge-row.ts";
import { CHARGE_SOURCES, chargeDigest } from "./charges.ts";
import { storedFacts } from "./facts.ts";
import {
  contentDigest,
  countedAt,
  countedSql,
  type Evidence,
  type MeasuredKind,
  newestSql,
  readEvidence,
} from "./model.ts";
import { lineageOf } from "./lineage.ts";
import { horizons } from "./periods.ts";
import { progressOf } from "./publish.ts";
import { checkDigest, isDisputed } from "./samples.ts";

/** How many facts one decision removes, so that its log entry stays small. */
const BATCH = 100;

interface Remains {
  readonly partition: string;
  readonly source: string;
  readonly eventId: string;
  readonly revision: number;
  readonly kind: MeasuredKind;
  readonly boundary: string;
  readonly digest: string;
  readonly countedAtMs: number;
  readonly disputed: boolean;
  /** The run it was about and the run above it, as `lineageOf` writes them. */
  readonly lineage: string;
}

function remember(tx: Queries, fact: Remains) {
  tx.run(sql`INSERT INTO trimmed_evidence(p,source,event_id,revision,kind,boundary,digest,counted_ms,disputed,lineage)
    VALUES (${fact.partition},${fact.source},${fact.eventId},${fact.revision},${fact.kind},${fact.boundary},
      ${fact.digest},${fact.countedAtMs},${Number(fact.disputed)},${fact.lineage})
    ON CONFLICT(p,source,event_id,revision) DO UPDATE SET
      boundary=excluded.boundary,digest=excluded.digest,counted_ms=excluded.counted_ms,
      disputed=max(trimmed_evidence.disputed,excluded.disputed),lineage=excluded.lineage
    WHERE trimmed_evidence.boundary<>excluded.boundary OR trimmed_evidence.digest<>excluded.digest
      OR trimmed_evidence.counted_ms<>excluded.counted_ms OR trimmed_evidence.disputed<excluded.disputed
      OR trimmed_evidence.lineage IS NOT excluded.lineage`);
}

/** Delete a fact with its earlier revisions. The rows that belong to it go
 * first, because replay applies every deletion on its own. */
export function removeFact(tx: Queries, fact: Evidence) {
  const rows = sql`p=${fact.partition} AND source=${fact.source} AND event_id=${fact.eventId}
    AND revision IN (SELECT revision FROM observation WHERE p=${fact.partition} AND source=${fact.source}
      AND event_id=${fact.eventId} AND run_id IS ${fact.runId} AND revision<=${fact.revision})`;
  for (const table of [
    "token_line",
    "applied_bundle",
    "learning_signal",
    "observation",
  ])
    tx.run(sql`DELETE FROM ${sql.raw(table)} WHERE ${rows}`);
}

export function removeCharge(
  tx: Queries,
  { provider, accountId, chargeId }: StoredCharge,
) {
  tx.run(sql`DELETE FROM charge WHERE p='work' AND provider=${provider}
    AND account_id=${accountId} AND charge_id=${chargeId}`);
}

const OPEN_ITEM =
  sql.raw(`EXISTS (SELECT 1 FROM source_item AS i WHERE i.p=o.p AND i.item=o.binding
  AND i.closed_ms IS NULL AND ifnull(i.source_state,'') NOT IN ('closed','merged')
  AND ifnull(i.workflow,'') NOT IN ('done','cancelled'))`);

/** The newest scope of an issue names the pulls that finish it. Its charges may
 * still wait for them, however long ago it was set. */
const NEWEST_SCOPE =
  sql.raw(`(o.source='tracker-history' AND json_extract(o.details,'$.event.eventKind')='scope'
  AND NOT EXISTS (SELECT 1 FROM observation AS s WHERE s.p=o.p AND s.binding=o.binding AND s.source=o.source
    AND json_extract(s.details,'$.event.eventKind')='scope' AND s.event_id<>o.event_id
    AND (s.occurred_ms,s.event_id)>(o.occurred_ms,o.event_id)
    AND NOT EXISTS (SELECT 1 FROM observation AS n WHERE n.p=s.p AND n.source=s.source
      AND n.event_id=s.event_id AND n.revision>s.revision)))`);

/** What later evidence counts on: a run above a later one, another claim of a
 * charge that was claimed later, the other report of one attempt. Without it
 * the later evidence would count again. */
function neededLater(beforeMs: number) {
  const later = sql`o.p='work' AND ${countedSql}>=${beforeMs}`;
  const charge = sql.raw("json_extract(o.event_id,'$[1]','$[2]','$[3]')");
  const attempt = sql.raw("o.source,o.work_id,o.attempt_no");
  const isCharge = sql.raw(`substr(o.event_id,1,10)='["charge",'`);
  const isResult = sql.raw(`substr(o.event_id,1,10)='["result",'`);
  return sql`(ifnull(o.run_id IN (
      WITH RECURSIVE above(run) AS (
        SELECT o.parent_id FROM observation AS o WHERE ${later} AND o.parent_id IS NOT NULL
        UNION SELECT r.parent_id FROM above JOIN observation AS r ON r.p='work' AND r.run_id=above.run
          WHERE r.parent_id IS NOT NULL)
      SELECT run FROM above),0)
    OR (${isCharge} AND ${charge} IN (SELECT ${charge} FROM observation AS o WHERE ${later} AND ${isCharge}))
    OR (${isResult} AND (${attempt}) IN (SELECT ${attempt} FROM observation AS o WHERE ${later} AND ${isResult})))`;
}

interface Cut {
  readonly partition: string;
  /** Evidence counted before this time has had its 28 days and its totals. */
  readonly beforeMs: number;
  readonly dailyMs: number;
}

function trimFacts(
  tx: Queries,
  { partition, beforeMs, dailyMs }: Cut,
  boundaries: BoundaryReader,
) {
  const kept =
    partition === "work"
      ? neededLater(beforeMs)
      : sql`(${OPEN_ITEM} OR ${NEWEST_SCOPE})`;
  const old = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source NOT IN ('tracker','forge','ci') AND ${countedSql}<${beforeMs}
      AND ${newestSql} AND NOT ${kept} ORDER BY ${countedSql} LIMIT ${BATCH}`,
  );
  for (const fact of old) {
    const countedAtMs = countedAt(fact);
    // A day whose total has expired has nothing left to count twice.
    if (fact.kind !== "report" && countedAtMs >= dailyMs)
      remember(tx, {
        ...fact,
        kind: fact.kind,
        boundary: boundaryKey(boundaries.of(fact)),
        digest: contentDigest(fact),
        countedAtMs,
        disputed: isDisputed(fact),
        lineage: lineageOf(fact),
      });
    removeFact(tx, fact);
  }
}

const LATER =
  sql.raw(`EXISTS (SELECT 1 FROM observation AS n WHERE n.p=o.p AND n.source=o.source
  AND n.event_id=o.event_id AND n.revision>o.revision)`);

/** A whole report goes when a later one replaced it. It has no totals. */
function trimReports(tx: Queries, { partition }: Cut, evidenceMs: number) {
  // The revision key can reject the latest report without fetching its row.
  // CASE makes that check precede a read of the unindexed observation date.
  tx.run(sql`DELETE FROM observation WHERE rowid IN (
    SELECT o.rowid FROM observation AS o WHERE o.p=${partition} AND o.source IN ('tracker','forge')
      AND CASE WHEN ${LATER} THEN o.observed_ms<${evidenceMs} ELSE 0 END LIMIT ${BATCH})`);
}

/** A check goes when a later report replaced it, or when its commit is not the
 * head of a pull. The last report of a head still decides that pull. */
function trimChecks(
  tx: Queries,
  { partition, beforeMs }: Cut,
  boundaries: BoundaryReader,
) {
  const old = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='ci' AND ${countedSql}<${beforeMs} AND (${LATER} OR o.binding NOT IN (
        SELECT '["commit","' || head_sha || '"]' FROM source_item WHERE p=${partition} AND head_sha IS NOT NULL))
      ORDER BY o.event_id,o.revision LIMIT ${BATCH}`,
  );
  for (const report of old) {
    const reports = storedFacts(tx, report);
    const [newest = report] = reports;
    const first = reports.at(-1);
    if (
      report.eventId.startsWith("trusted:") &&
      first?.revision === report.revision &&
      !isRemembered(tx, report)
    )
      remember(tx, {
        ...report,
        kind: "check",
        boundary: boundaryKey(boundaries.of(report)),
        digest: checkDigest(newest),
        countedAtMs: countedAt(report),
        disputed: isDisputed(newest),
        lineage: "{}",
      });
    removeFact(tx, report);
  }
}

const isRemembered = (tx: Queries, { partition, source, eventId }: Evidence) =>
  tx.all(
    sql`SELECT 1 FROM trimmed_evidence WHERE p=${partition} AND source=${source} AND event_id=${eventId} LIMIT 1`,
  ).length > 0;

/** A charge stays while its work is open. Once it has moved to the period of
 * the merge, it goes when both its days have had their time. */
function trimCharges(
  tx: Queries,
  { beforeMs }: Cut,
  boundaries: BoundaryReader,
) {
  const old = readCharges(
    tx,
    sql`merge_ms IS NOT NULL AND max(merge_ms,occurred_ms)<${beforeMs} ORDER BY merge_ms LIMIT ${BATCH}`,
  );
  for (const charge of old) {
    const remains = {
      partition: "work",
      eventId: chargeKey(charge),
      revision: charge.revision,
      boundary: boundaryKey(boundaries.ofWork(charge)),
      digest: chargeDigest(charge),
      disputed: charge.conflicted,
      lineage: "{}",
    };
    for (const kind of ["charge", "merged"] as const)
      remember(tx, {
        ...remains,
        kind,
        source: CHARGE_SOURCES[kind],
        countedAtMs:
          kind === "charge"
            ? charge.occurredAtMs
            : (charge.mergedAtMs ?? charge.occurredAtMs),
      });
    removeCharge(tx, charge);
  }
}

/** Remove one batch of evidence that has had its time. Nothing goes before the
 * totals of its day are stored. */
export function trimEvidence(tx: Queries, partition: string, nowMs: number) {
  const { evidenceMs, dailyMs } = horizons(nowMs);
  const { dayMs } = progressOf(tx, partition);
  const cut = {
    partition,
    beforeMs: Math.min(evidenceMs, dayMs),
    dailyMs,
  };
  const boundaries = boundaryReader(tx);
  trimFacts(tx, cut, boundaries);
  trimChecks(tx, cut, boundaries);
  trimReports(tx, cut, evidenceMs);
  if (partition.startsWith("repo:"))
    trimApprovalReceipts(tx, partition, evidenceMs, BATCH);
  if (partition === "work") trimCharges(tx, cut, boundaries);
}

const batchOf = (table: string, where: SQL) =>
  sql`DELETE FROM ${sql.raw(table)} WHERE rowid IN (
    SELECT rowid FROM ${sql.raw(table)} WHERE ${where} LIMIT ${BATCH})`;

/** Remove the totals that have had their time: days after 400 days and months
 * after 24 months. What is left of trimmed evidence goes with its day. */
export function expireTotals(tx: Queries, partition: string, nowMs: number) {
  const { dailyMs, monthlyMs } = horizons(nowMs);
  // A day stays until the total of its month holds it.
  const days = Math.min(dailyMs, progressOf(tx, partition).monthMs);
  tx.run(
    batchOf(
      "period_summary",
      sql`p=${partition} AND ((resolution='day' AND start_ms<${days})
        OR (resolution='month' AND start_ms<${monthlyMs}))`,
    ),
  );
  tx.run(
    batchOf(
      "trimmed_evidence",
      sql`p=${partition} AND counted_ms<${days} AND NOT EXISTS (SELECT 1 FROM observation AS o
        WHERE o.p=trimmed_evidence.p AND o.source=trimmed_evidence.source AND o.event_id=trimmed_evidence.event_id)`,
    ),
  );
}
