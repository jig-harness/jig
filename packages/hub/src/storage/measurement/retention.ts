// Scope: ending the life of measurements. Evidence goes 28 days after the end
// of its UTC day, and only when the totals of that day are stored. What is left
// of it is enough to know it again. Some evidence stays longer, because later
// reads are compared with it or later facts rest on it.
import { type SQL, sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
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
  countedOrder,
  countedSql,
  type Evidence,
  fields,
  type MeasuredKind,
  newestSql,
  readEvidence,
} from "./model.ts";
import { expiredLineage, lineageOf } from "./lineage.ts";
import { countedFor } from "./other-report.ts";
import { horizons } from "./periods.ts";
import { progressOf } from "./publish.ts";
import { checkDigest, isDisputed } from "./samples.ts";
import { nextOldWork, oldWorkGoes } from "./old-work.ts";

/** How many facts one decision removes. Each takes several writes, and nothing
 * else is answered meanwhile. */
const BATCH = 40;
/** How many batches of old work one decision looks at while all of it stays. */
const LOOKS = 5;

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
  /** The run it was about, the run above it and what it counted for the other
   * report of its attempt, as `lineageOf` writes them. */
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
  if (fact.partition === "work") oldWorkGoes(tx, fact);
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

/** The claim `o` comes before the claim `l` in the order of `claimsOf`, so it
 * stands for their charge while `l` is counted in it. */
const STANDS_BEFORE = sql.raw(`(o.revision>l.revision
  OR (o.revision=l.revision AND (o.source,o.event_id)<(l.source,l.event_id)))`);

/** What later evidence counts on: a run above a later one, another claim of a
 * charge that was claimed later, the other report of one attempt. Without it
 * the later evidence would count again. Each question goes to an index with the
 * row `o`, because there are 28 days of later evidence to look through. Each
 * names its index and its order: SQLite would go through all of it by time.
 * A run above stays for later evidence that is old as well, and so does the
 * claim that stands for a later claim of its charge: that evidence goes in a
 * later portion, and a late report between the two would count it again
 * without the row it is counted in. The other report of an attempt leaves a
 * record instead (`countedFor`). */
function neededLater(beforeMs: number) {
  const later = sql`l.p='work' AND COALESCE(l.occurred_ms,l.observed_ms)>=${beforeMs}`;
  const after =
    sql.raw(`l.p='work' AND (COALESCE(l.occurred_ms,l.observed_ms),l.source,l.event_id)
    >(COALESCE(o.occurred_ms,o.observed_ms),o.source,o.event_id)
    AND NOT (l.source=o.source AND l.event_id=o.event_id)`);
  // The event of a claim goes on after the charge with a comma, the character
  // before the hyphen.
  const charge = sql.raw(
    `'["charge",' || substr(json_extract(o.event_id,'$[1]','$[2]','$[3]'),2,
      length(json_extract(o.event_id,'$[1]','$[2]','$[3]'))-2)`,
  );
  return sql`(EXISTS (
      WITH RECURSIVE below(run) AS (
        SELECT o.run_id
        UNION SELECT r.run_id FROM below CROSS JOIN observation AS r INDEXED BY observation_parent
          ON r.p='work' AND r.parent_id=below.run
          WHERE r.run_id IS NOT NULL)
      SELECT 1 FROM below CROSS JOIN observation AS l INDEXED BY observation_parent
        ON l.parent_id=below.run AND ${after})
    OR (substr(o.event_id,1,10)='["charge",' AND EXISTS (SELECT 1 FROM observation AS l INDEXED BY observation_event
      WHERE l.event_id>=${charge} || ',' AND l.event_id<${charge} || '-'
        AND (${later} OR (${after} AND ${STANDS_BEFORE}))))
    OR (substr(o.event_id,1,10)='["result",' AND EXISTS (SELECT 1 FROM observation AS l INDEXED BY work_history
      WHERE ${later} AND l.work_id=o.work_id AND l.attempt_no=o.attempt_no AND l.source=o.source
        AND substr(l.event_id,1,10)='["result",')))`;
}

interface Cut {
  readonly partition: string;
  /** Evidence counted before this time has had its 28 days and its totals. */
  readonly beforeMs: number;
  readonly dailyMs: number;
}

const factKey = ({ source, eventId, revision }: Evidence) =>
  canonicalJson([source, eventId, revision]);

function trimFacts(
  tx: Queries,
  { partition, beforeMs, dailyMs }: Cut,
  boundaries: BoundaryReader,
  range = sql`${countedSql}<${beforeMs}`,
) {
  const kept =
    partition === "work"
      ? neededLater(beforeMs)
      : sql`(${OPEN_ITEM} OR ${NEWEST_SCOPE})`;
  const old = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source NOT IN ('tracker','forge','ci') AND ${range}
      AND ${newestSql} AND NOT ${kept} ${countedOrder} LIMIT ${BATCH}`,
  );
  const going = new Set(old.map(factKey));
  const stays = (fact: Evidence) => !going.has(factKey(fact));
  for (const fact of old) {
    const countedAtMs = countedAt(fact);
    const counted = countedFor(tx, fact, stays);
    // A day whose total has expired has nothing left to count twice, unless
    // the report counted something for one that stays.
    if (
      fact.kind !== "report" &&
      (countedAtMs >= dailyMs || counted.length > 0)
    )
      remember(tx, {
        ...fact,
        kind: fact.kind,
        boundary: boundaryKey(boundaries.of(fact)),
        digest: contentDigest(fact),
        countedAtMs,
        disputed: isDisputed(fact),
        lineage:
          countedAtMs >= dailyMs
            ? lineageOf(fact, counted)
            : expiredLineage(fact.runId, counted),
      });
    removeFact(tx, fact);
  }
  return old;
}

/** Remove the next batch of old work. Rows that have to stay are looked at
 * once. Answers true while there may be more to look at. */
function trimWork(tx: Queries, cut: Cut, boundaries: BoundaryReader) {
  for (let look = 0; look < LOOKS; look++) {
    const next = nextOldWork(tx, cut.beforeMs, BATCH);
    if (!next) return false;
    const gone = trimFacts(tx, cut, boundaries, next.range);
    // The next step looks at this batch again, since the decision may be undone.
    if (gone.length > 0) return true;
    next.stay();
    if (next.isLast) return false;
  }
  return true;
}

const LATER =
  sql.raw(`EXISTS (SELECT 1 FROM observation AS n WHERE n.p=o.p AND n.source=o.source
  AND n.event_id=o.event_id AND n.revision>o.revision)`);
const EARLIER =
  sql.raw(`EXISTS (SELECT 1 FROM observation AS n WHERE n.p=o.p AND n.source=o.source
  AND n.event_id=o.event_id AND n.revision<o.revision)`);

/** A whole report goes when a later one replaced it. It has no totals. */
function trimReports(tx: Queries, { partition }: Cut, evidenceMs: number) {
  // Source snapshots have no occurrence time, so observation_counted can seek
  // straight to the old reports. Check supersession before taking any away.
  tx.run(sql`DELETE FROM observation WHERE rowid IN (
    SELECT o.rowid FROM observation AS o INDEXED BY observation_counted
      WHERE o.p=${partition} AND o.source IN ('tracker','forge')
      AND ${countedSql}<${evidenceMs} AND ${LATER} LIMIT ${BATCH})`);
}

/** A check goes when a later report replaced it, or when its commit is not the
 * head of a pull. The last report of a head still decides that pull. The first
 * report of a check goes before the others, because it stays as a remnant. */
function trimChecks(
  tx: Queries,
  { partition, beforeMs }: Cut,
  boundaries: BoundaryReader,
) {
  const old = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='ci' AND ${countedSql}<${beforeMs} AND (${LATER} OR o.binding NOT IN (
        SELECT '["commit","' || head_sha || '"]' FROM source_item WHERE p=${partition} AND head_sha IS NOT NULL))
      AND NOT ${EARLIER} ${countedOrder} LIMIT ${BATCH}`,
  );
  for (const report of old) {
    const [newest = report] = storedFacts(tx, report);
    if (report.eventId.startsWith("trusted:") && !isRemembered(tx, report))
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
 * totals of its day are stored. Answers true while old work is left to look at. */
export function trimEvidence(tx: Queries, partition: string, nowMs: number) {
  const { evidenceMs, dailyMs } = horizons(nowMs);
  const { dayMs } = progressOf(tx, partition);
  const cut = {
    partition,
    beforeMs: Math.min(evidenceMs, dayMs),
    dailyMs,
  };
  const boundaries = boundaryReader(tx);
  if (partition === "work") {
    // Work has no checks and no reports of a source.
    const more = trimWork(tx, cut, boundaries);
    trimCharges(tx, cut, boundaries);
    return more;
  }
  trimFacts(tx, cut, boundaries);
  trimChecks(tx, cut, boundaries);
  trimReports(tx, cut, evidenceMs);
  return false;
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
  expireRemains(tx, partition, days);
}

const storedAs = (event: SQL) => sql`EXISTS (SELECT 1 FROM observation AS o
  WHERE o.p=t.p AND o.source=t.source AND o.event_id IN (${event}))`;
const OWN = storedAs(sql`t.event_id`);
/** The other report of an attempt. Only a report has one: the event of a claim
 * may end in a run named "proposal", and is then only itself. */
const swapped = (from: string, to: string) =>
  sql.raw(
    `CASE WHEN t.kind='run' THEN replace(t.event_id,',"${from}"]',',"${to}"]') ELSE t.event_id END`,
  );
const OTHER = storedAs(
  sql`${swapped("proposal", "terminal")},${swapped("terminal", "proposal")}`,
);

/** End what is left of the evidence of expired days. While the other report of
 * its attempt is stored, a report leaves what that one still asks for. */
function expireRemains(tx: Queries, partition: string, beforeMs: number) {
  const rows = tx.all<{
    rowid: bigint;
    lineage: string | null;
    is_asked: bigint;
  }>(
    sql`SELECT rowid,lineage,CASE WHEN ${OTHER} THEN 1 ELSE 0 END AS is_asked FROM trimmed_evidence AS t
      WHERE t.p=${partition} AND t.counted_ms<${beforeMs} AND NOT ${OWN}
        AND (t.lineage IS NULL OR json_extract(t.lineage,'$.expired') IS NULL OR NOT ${OTHER}) LIMIT ${BATCH}`,
  );
  const gone: number[] = [];
  for (const { rowid, lineage, is_asked } of rows) {
    const said = fields(lineage && parseStoredJson(lineage));
    // Rows from before the Hub kept lineage have nothing to tell.
    if (Number(is_asked) === 0 || !said || said.unknown === true)
      gone.push(Number(rowid));
    else
      tx.run(sql`UPDATE trimmed_evidence SET lineage=${expiredLineage(said.run, said.countedFor)}
        WHERE rowid=${rowid}`);
  }
  if (gone.length > 0)
    tx.run(sql`DELETE FROM trimmed_evidence
      WHERE rowid IN (SELECT value FROM json_each(${canonicalJson(gone)}))`);
}
