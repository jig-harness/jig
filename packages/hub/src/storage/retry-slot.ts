// Scope: whether a person granted one more attempt that no claim has spent yet.
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";

/** An available slot granted by a viewer after this work's latest attempt. */
export function hasRetrySlot(tx: Queries, workId: string): boolean {
  return (
    first(
      tx,
      sql`SELECT 1 FROM work_order w JOIN control_request r
    ON r.p=w.p AND r.target=w.work_id
    WHERE w.p='work' AND w.work_id=${workId} AND w.remaining=1 AND r.action='retry'
    AND json_extract(r.arguments,'$.attempt')=(SELECT max(attempt_no) FROM attempt
      WHERE p=w.p AND work_id=w.work_id)`,
    ) !== undefined
  );
}

/** Whether a person asked for the rest of this issue while its latest attempt,
 * which a host gave back unused, is still available. That request grants
 * nothing, so only what Work says and a second request depend on it. */
export const restIsWanted = (tx: Queries, workId: string): boolean =>
  first(
    tx,
    sql`SELECT 1 FROM work_order w JOIN control_request r
    ON r.p=w.p AND r.target=w.work_id
    WHERE w.p='work' AND w.work_id=${workId} AND w.remaining>0 AND r.action='retry'
    AND json_extract(r.arguments,'$.restAfterAttempt')=(SELECT max(attempt_no) FROM attempt
      WHERE p=w.p AND work_id=w.work_id)`,
  ) !== undefined;
