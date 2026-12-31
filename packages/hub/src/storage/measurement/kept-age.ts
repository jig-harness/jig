// Scope: the age at which what the Hub keeps of runs goes, whole: the row of a
// run, the facts of its claim, the row of a change, the waits that ended and the
// answers to reviews.
// Without its name a row would still match one of the launches that stay. No
// place is remembered: each step finds the oldest rows by the index, so rows that
// a restored copy or an older Hub brings back go as well.
import { type SQL, sql } from "drizzle-orm/sql";
import { CLAIM_FACTS } from "../claim-facts.ts";
import type { Queries } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import { ENDED_WAIT, REVIEW_ANSWERS } from "../source-events.ts";
import { CHANGE_RECORD } from "./change-record.ts";
import { lookAtPackagesAgain } from "./kept-packages.ts";
import { keptAfter } from "./periods.ts";
import { RUN_RECORD } from "./run-record.ts";

/** How many rows one decision removes. */
const BATCH = 100;

/** A claim holds its start alone. While a report or an answer of its attempt is
 * younger, that run has not had its time. */
const runEndedBy = (atMs: number) =>
  sql`NOT EXISTS (SELECT 1 FROM event_record AS r WHERE r.p=e.p AND r.family IN (${RUN_RECORD},${REVIEW_ANSWERS})
    AND r.entity=e.entity AND r.revision=e.revision AND r.occurred_ms>${atMs})`;

/** The oldest rows of a family. The index leads by binding, so each binding is
 * asked for by itself, and the young rows are never read. */
const oldRows = (
  tx: Queries,
  partition: string,
  family: string,
  atMs: number,
  isOver: SQL,
) =>
  tx.all<{ entity: string; revision: bigint }>(
    sql`WITH RECURSIVE named(binding) AS (
        SELECT min(binding) FROM event_record WHERE p=${partition} AND family=${family}
        UNION ALL SELECT (SELECT min(n.binding) FROM event_record AS n
          WHERE n.p=${partition} AND n.family=${family} AND n.binding>named.binding)
        FROM named WHERE named.binding IS NOT NULL)
      SELECT e.entity,e.revision FROM named CROSS JOIN event_record AS e
        ON e.p=${partition} AND e.family=${family} AND e.binding=named.binding AND e.occurred_ms<=${atMs}
      WHERE ${isOver} LIMIT ${BATCH}`,
  );

/** Remove the next rows that have had their time, and say whether any had. A wait has its own end, a
 * comment the day on which it was raised, a change the day on which it ended, and a claim whose run never said that
 * it ended counts from its start. */
export function forgetOldKept(
  tx: Queries,
  partition: string,
  nowMs: number,
): boolean {
  if (partition !== "work" && !partition.startsWith("repo:")) return false;
  const atMs = keptAfter(nowMs);
  for (const family of [
    CHANGE_RECORD,
    CLAIM_FACTS,
    RUN_RECORD,
    REVIEW_ANSWERS,
    ENDED_WAIT,
  ]) {
    const isOver = family === CLAIM_FACTS ? runEndedBy(atMs) : sql`1=1`;
    const old = oldRows(tx, partition, family, atMs, isOver);
    if (old.length === 0) continue;
    tx.run(sql`DELETE FROM event_record WHERE p=${partition} AND family=${family}
      AND (entity,revision) IN (SELECT CAST(json_extract(value,'$[0]') AS TEXT),
        CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(${canonicalJson(
          old.map(({ entity, revision }) => [entity, String(revision)]),
        )}))`);
    if (family === CLAIM_FACTS) lookAtPackagesAgain(tx);
    return true;
  }
  return false;
}
