// Scope: the trusted reads that complete refreshes prompted by webhooks.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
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
