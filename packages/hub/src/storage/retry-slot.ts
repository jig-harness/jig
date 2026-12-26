// Scope: whether a person granted one more attempt that no claim has spent yet.
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";

const slotOf = (
  workId: string,
) => sql`SELECT 1 FROM work_order w JOIN control_request r
    ON r.p=w.p AND r.target=w.work_id
    WHERE w.p='work' AND w.work_id=${workId} AND w.remaining=1 AND r.action='retry'
    AND json_extract(r.arguments,'$.attempt')=(SELECT max(attempt_no) FROM attempt
      WHERE p=w.p AND work_id=w.work_id)`;

/** An available slot granted by a viewer after this work's latest attempt. */
export const hasRetrySlot = (tx: Queries, workId: string): boolean =>
  first(tx, slotOf(workId)) !== undefined;

/** Such a slot that was granted only because the follow-up of each listed
 * author's merge was over, as the request says. */
export const slotRestsOnMerge = (tx: Queries, workId: string): boolean =>
  first(
    tx,
    sql`${slotOf(workId)} AND json_extract(r.arguments,'$.afterAdoptedMerge')=1`,
  ) !== undefined;
