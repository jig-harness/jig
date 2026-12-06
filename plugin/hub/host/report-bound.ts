/**
 * The host outbox's byte bound. Receipts already leave the outbox once they
 * are older than the hub keeps them (`RECEIPT_RETENTION_MS`), and other
 * records after the general retention, but that bounds the outbox in time
 * only: its size follows how large receipts are and how many repositories
 * the host serves. Over `OUTBOX_BYTES` of live database pages, receipts are
 * dropped, the oldest first: those the hub already acknowledged, which costs
 * the hub nothing, then those still waiting to be sent (staging has already
 * put the ones numbered but not acknowledged back among them).
 *
 * Current-state records (the line, launches, outcomes and the rest) are kept
 * ahead of every receipt and never dropped for bytes: staging writes each
 * again from its source while the source holds it, so dropping one would
 * only stage it again on the next tick. Their age bound keeps them small.
 *
 * A receipt the bound drops is remembered as rejected, so its file is not
 * read and staged again on the next tick.
 */
import type { Database } from "bun:sqlite";
import type { ReportVolume } from "../../dispatch/receipts.ts";
import { inTransaction } from "../../shared/records/db.ts";
import { rejectReceipt } from "./report-receipts.ts";

/** The most bytes of live database pages the host outbox keeps. */
export const OUTBOX_BYTES = 256 * 1024 * 1024;

interface Held {
  rowid: number;
  key: string;
  bytes: number;
  observedAt: number;
}

/** A class of receipts, the oldest first, and how to drop one of them. */
interface Tier {
  rows: string;
  drop: string;
  /** Whether a receipt of the class was never acknowledged by the hub. */
  unsent: boolean;
}

// `length` of a blob counts bytes, and every SQLite build has it.
const TIERS: readonly Tier[] = [
  {
    rows: `SELECT rowid, key, length(CAST(body AS BLOB)) AS bytes, observed_at AS observedAt
      FROM report_records WHERE kind = 'receipt' AND revision <= ?
      ORDER BY observed_at, rowid`,
    drop: "DELETE FROM report_records WHERE rowid = ?",
    unsent: false,
  },
  {
    rows: `SELECT rowid, key, length(CAST(body AS BLOB)) AS bytes, observed_at AS observedAt
      FROM report_receipts WHERE ? IS NOT NULL ORDER BY observed_at, rowid`,
    drop: "DELETE FROM report_receipts WHERE rowid = ?",
    unsent: true,
  },
];

function pragma(db: Database, name: string): number {
  const row = db.query<Record<string, number>, []>(`PRAGMA ${name}`).get();
  return row?.[name] ?? 0;
}

/**
 * The bytes of the outbox's live pages: its pages less the free ones. It
 * reads no record, so it costs the same however large the outbox is.
 */
export function outboxBytes(outbox: Database): number {
  return (
    (pragma(outbox, "page_count") - pragma(outbox, "freelist_count")) *
    pragma(outbox, "page_size")
  );
}

/** The oldest receipts of `tier` whose bodies cover `excess` bytes. */
function oldest(
  outbox: Database,
  tier: Tier,
  acknowledgement: number,
  excess: number,
): Held[] {
  const chosen: Held[] = [];
  let left = excess;
  for (const row of outbox
    .query<Held, [number]>(tier.rows)
    .iterate(acknowledgement)) {
    if (left <= 0) break;
    chosen.push(row);
    left -= row.bytes;
  }
  return chosen;
}

/**
 * Drop receipts until the outbox's live pages fit in `limit` bytes, in the
 * order the module states. Returns the receipts dropped before the hub
 * acknowledged them, and their bytes.
 */
export function boundOutbox(
  outbox: Database,
  acknowledgement: number,
  limit = OUTBOX_BYTES,
): ReportVolume {
  const dropped = { records: 0, bytes: 0 };
  let excess = outboxBytes(outbox) - limit;
  if (excess <= 0) return dropped;
  inTransaction(outbox, () => {
    for (const tier of TIERS) {
      const drop = outbox.query(tier.drop);
      for (const row of oldest(outbox, tier, acknowledgement, excess)) {
        drop.run(row.rowid);
        rejectReceipt(outbox, row.key, row.observedAt);
        excess -= row.bytes;
        if (tier.unsent) {
          dropped.records++;
          dropped.bytes += row.bytes;
        }
      }
    }
  });
  return dropped;
}
