// Scope: the serial this database has applied and the decision clock that
// travels with Push-relevant writes in the existing SQLite redo format.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";

export function readPosition(db: Queries) {
  return first<{
    serial: bigint;
    op_id: string | null;
    fence: bigint;
    epoch: bigint;
  }>(
    db,
    sql`SELECT serial,op_id,fence,epoch FROM recovery_position WHERE singleton=1`,
  );
}

export const DECISION_CLOCK = "decision-clock";

/** Keep one timestamp row per partition. The redo log holds every update to
 * it, while the SQLite schema and the log entry format stay the same. */
export function recordDecisionTime(
  db: Queries,
  partition: string,
  serial: number,
  atMs: number,
): void {
  db.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
    VALUES (${partition},${DECISION_CLOCK},'',0,'',${atMs},${String(serial)})
    ON CONFLICT(p,family,entity,revision) DO UPDATE
    SET occurred_ms=excluded.occurred_ms,body=excluded.body`);
}

/** Old log entries may carry no clock. Match the serial so a decision without
 * an update cannot inherit the timestamp of an earlier one. */
export function readDecisionTime(
  db: Queries,
  partition: string,
  serial: number,
): number | undefined {
  const found = first<{ occurred_ms: bigint }>(
    db,
    sql`SELECT occurred_ms FROM event_record
      WHERE p=${partition} AND family=${DECISION_CLOCK} AND entity='' AND revision=0
        AND body=${String(serial)}`,
  );
  return found && storedInteger(found.occurred_ms, "decision clock");
}
