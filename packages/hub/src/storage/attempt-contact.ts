// Scope: receipt time of accepted host messages about a specific attempt.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";

export const ATTEMPT_CONTACT = "attempt-contact";

/** Keep the latest Hub receipt of an accepted report for this attempt. */
export function recordAttemptContact(
  tx: Queries,
  workId: string,
  attempt: number,
  nowMs: number,
) {
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${ATTEMPT_CONTACT},${workId},${attempt},${workId},${nowMs},'{}')
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET occurred_ms=excluded.occurred_ms
    WHERE excluded.occurred_ms>event_record.occurred_ms`);
}
