// Scope: the trusted reads that complete refreshes prompted by webhooks.
import { sql } from "drizzle-orm/sql";
import { type Queries, readQuery, storedInteger } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import type { CapturedTarget } from "./source-model.ts";

/** The receipt stays available for deduplication. The capture proves this
 * read covered the delivery, independently of when Work applies its delta. */
export function completeDeliveryRefresh(
  tx: Queries,
  { partition, target, watermark }: CapturedTarget,
  observedAtMs: number,
) {
  if (watermark === 0) return;
  const body = canonicalJson({ version: 1, capturedWatermark: watermark });
  tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
    SELECT receipt.p,'delivery-refresh',receipt.entity,1,receipt.binding,${observedAtMs},${body}
    FROM event_record AS receipt
    WHERE receipt.p=${partition} AND receipt.family='delivery' AND receipt.binding=${target}
      AND NOT EXISTS (SELECT 1 FROM event_record AS complete
        WHERE complete.p=receipt.p AND complete.family='delivery-refresh' AND complete.entity=receipt.entity)
      AND EXISTS (SELECT 1 FROM invalidation
        WHERE p=receipt.p AND target=receipt.binding AND watermark<=${watermark}
          AND json_extract(delta,'$.kind')='delivery'
          AND json_extract(delta,'$.entity')=receipt.entity)
    ON CONFLICT(p,family,entity,revision) DO NOTHING`);
}

export const deliveryReceiptOperations = (db: Queries) => ({
  /** When the Hub received each delivery that the read of this capture made
   * good, for a read observed since `sinceMs`. Both times are stored, so a
   * delivery that waited over a restart counts its whole wait. */
  coveredDeliveries: (
    { partition, target, watermark }: CapturedTarget,
    sinceMs: number,
  ): readonly number[] =>
    readQuery(() =>
      db
        .all<{ received_ms: number | bigint }>(
          sql`SELECT receipt.occurred_ms AS received_ms
            FROM event_record AS complete JOIN event_record AS receipt
              ON receipt.p=complete.p AND receipt.family='delivery'
                AND receipt.entity=complete.entity AND receipt.revision=1
            WHERE complete.p=${partition} AND complete.family='delivery-refresh'
              AND complete.binding=${target} AND complete.occurred_ms>=${sinceMs}
              AND json_extract(complete.body,'$.capturedWatermark')=${watermark}`,
        )
        .map(({ received_ms }) => storedInteger(received_ms, "receipt time")),
    ),
});
