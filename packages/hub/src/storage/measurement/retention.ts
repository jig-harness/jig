// Scope: ending the life of measurements. Evidence goes 28 days after the end
// of its UTC day, and only when the totals of that day are stored. What is left
// of it is enough to know it again. The current report of an item and the
// history of an open one stay, because later reads are compared with them.
import { type SQL, sql } from "drizzle-orm/sql";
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
import { horizons } from "./periods.ts";
import { progressOf } from "./publish.ts";
import { checkDigest } from "./samples.ts";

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
}

function remember(tx: Queries, fact: Remains) {
  tx.run(sql`INSERT INTO trimmed_evidence(p,source,event_id,revision,kind,boundary,digest,counted_ms)
    VALUES (${fact.partition},${fact.source},${fact.eventId},${fact.revision},${fact.kind},${fact.boundary},
      ${fact.digest},${fact.countedAtMs})
    ON CONFLICT(p,source,event_id,revision) DO UPDATE SET
      boundary=excluded.boundary,digest=excluded.digest,counted_ms=excluded.counted_ms
    WHERE trimmed_evidence.boundary<>excluded.boundary OR trimmed_evidence.digest<>excluded.digest
      OR trimmed_evidence.counted_ms<>excluded.counted_ms`);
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
  const old = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source NOT IN ('tracker','forge','ci') AND ${countedSql}<${beforeMs}
      AND ${newestSql} AND NOT ${OPEN_ITEM} ORDER BY ${countedSql} LIMIT ${BATCH}`,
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
      });
    removeFact(tx, fact);
  }
}

const LATER =
  sql.raw(`EXISTS (SELECT 1 FROM observation AS n WHERE n.p=o.p AND n.source=o.source
  AND n.event_id=o.event_id AND n.revision>o.revision)`);

/** A whole report goes when a later one replaced it. It has no totals. */
function trimReports(tx: Queries, { partition }: Cut, evidenceMs: number) {
  tx.run(sql`DELETE FROM observation WHERE rowid IN (
    SELECT o.rowid FROM observation AS o WHERE o.p=${partition} AND o.source IN ('tracker','forge')
      AND o.observed_ms<${evidenceMs} AND ${LATER} LIMIT ${BATCH})`);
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
      boundary: boundaryKey(boundaries.ofWork(charge.workId)),
      digest: chargeDigest(charge),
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
