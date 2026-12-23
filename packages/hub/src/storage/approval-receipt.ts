// Scope: the approval decision stored alongside a pull observation. The
// comparison and requirements stay available after the review details expire.
import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { Queries } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import { eventBody } from "./source-events.ts";

export function reviewDigest(events: unknown) {
  return digestBytes(new TextEncoder().encode(canonicalJson(events)));
}

/** Both receipt formats represent the same comparison and review set. */
export function compactApprovalReceipt(body: string): string {
  const { events, ...receipt } = eventBody(body);
  return events === undefined
    ? body
    : canonicalJson({ ...receipt, reviewDigest: reviewDigest(events) });
}

/** Remove inline review identities from older receipts, keeping their
 * approval comparison, revision and occurrence time. */
export function trimApprovalReceipts(
  tx: Queries,
  partition: string,
  beforeMs: number,
  limit: number,
) {
  const old = tx.all<{ entity: string; revision: bigint; body: string }>(
    sql`SELECT entity,revision,body FROM event_record
      WHERE p=${partition} AND family='approval' AND occurred_ms<${beforeMs}
        AND json_type(body,'$.events') IS NOT NULL
      ORDER BY entity,revision LIMIT ${limit}`,
  );
  for (const { entity, revision, body } of old)
    tx.run(sql`UPDATE event_record SET body=${compactApprovalReceipt(body)}
      WHERE p=${partition} AND family='approval' AND entity=${entity}
        AND revision=${revision}`);
}
