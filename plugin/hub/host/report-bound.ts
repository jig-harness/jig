/**
 * The host outbox's byte bound. Receipts already leave the outbox once they
 * are older than the hub keeps them (`RECEIPT_RETENTION_MS`), and other
 * records after the general retention, but that bounds the outbox in time
 * only: its size follows how large receipts are and how many repositories
 * the host serves. Over `OUTBOX_BYTES` of live pages, receipts are dropped,
 * the oldest first: those the hub already acknowledged, which costs the
 * hub nothing, then those still waiting to be sent (staging has already
 * put the ones numbered but not acknowledged back among them).
 *
 * Current-state records (the line, launches, outcomes and the rest) are kept
 * ahead of every receipt and never dropped for bytes: staging writes each
 * again from its source while the source holds it, so dropping one would
 * only stage it again on the next tick. Their age bound keeps them small.
 * A host whose current-state records and database overhead alone exceed the
 * bound therefore stays above it, however many receipts are dropped: the
 * trimming reports the bytes still over, and the tick warns and carries them
 * on its receipt as `hubReport.overbound`.
 *
 * A receipt the bound drops is remembered as rejected, so its file is not
 * read and staged again on the next tick. A hub that lost its state and
 * asks for everything again clears the markers, so receipts dropped for the
 * bound are read from their files once more; a file rejected for its size
 * is rejected again by the same check.
 *
 * A receipt dropped before the hub acknowledged it is a loss, and the loss
 * is counted on the tick's receipt. The count is written to the outbox with
 * the deletion and read back into every later count until a receipt has
 * recorded it, so a drain that stops between the deletion and the receipt
 * still reports what it dropped.
 */
import type { Database } from "bun:sqlite";
import type { ReportVolume } from "../../dispatch/receipts.ts";
import { inTransaction } from "../../shared/records/db.ts";
import { rejectReceipt } from "./report-receipts.ts";

/** The most bytes of live pages the host outbox keeps. */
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

/** What trimming the outbox to its byte bound did. */
export interface BoundOutbox {
  /**
   * Receipts dropped unsent, including a loss an earlier drain recorded
   * nowhere but the outbox.
   */
  dropped: ReportVolume;
  /**
   * Live bytes still above the bound after every eligible receipt was
   * dropped: current-state records and database overhead alone exceed it.
   */
  over?: number;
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

/** The receipts of `tier`, the oldest first, as far as the caller drops them. */
function* oldest(
  outbox: Database,
  tier: Tier,
  acknowledgement: number,
): Generator<Held> {
  for (const row of outbox
    .query<Held, [number]>(tier.rows)
    .iterate(acknowledgement))
    yield row;
}

/** The receipts dropped unsent that no tick receipt has recorded yet. */
function pendingDrop(outbox: Database): ReportVolume {
  const row = outbox
    .query<Record<string, number>, []>(
      "SELECT records, bytes FROM report_pending_drop WHERE id = 1",
    )
    .get();
  return { records: row?.records ?? 0, bytes: row?.bytes ?? 0 };
}

/** Keep the loss accounting with the deletions it belongs to. */
function rememberDrop(outbox: Database, dropped: ReportVolume): void {
  outbox
    .query(
      "INSERT OR REPLACE INTO report_pending_drop (id, records, bytes) VALUES (1, ?, ?)",
    )
    .run(dropped.records, dropped.bytes);
}

/** Clear the loss accounting a tick receipt has recorded. */
export function clearPendingDrop(outbox: Database): void {
  outbox.query("DELETE FROM report_pending_drop WHERE id = 1").run();
}

/**
 * Drop receipts until the outbox's live pages fit in `limit` bytes, in the
 * order the module states. Returns the receipts dropped before the hub
 * acknowledged them, their bytes, and any loss an earlier drain recorded
 * nowhere but the outbox — plus the bytes still over the bound when every
 * eligible receipt was dropped.
 */
export function boundOutbox(
  outbox: Database,
  acknowledgement: number,
  limit = OUTBOX_BYTES,
): BoundOutbox {
  const dropped = pendingDrop(outbox);
  if (outboxBytes(outbox) <= limit) return { dropped };
  inTransaction(outbox, () => {
    let under = false;
    for (const tier of TIERS) {
      const drop = outbox.query(tier.drop);
      for (const row of oldest(outbox, tier, acknowledgement)) {
        // Deleting a small receipt can free no whole page, and the rejection
        // markers take space as well: only the live pages say when the
        // outbox fits, so they are read again before every receipt the loop
        // would drop.
        if (outboxBytes(outbox) <= limit) {
          under = true;
          break;
        }
        drop.run(row.rowid);
        rejectReceipt(outbox, row.key, row.observedAt);
        if (tier.unsent) {
          dropped.records++;
          dropped.bytes += row.bytes;
        }
      }
      if (under) break;
    }
    rememberDrop(outbox, dropped);
  });
  const over = outboxBytes(outbox) - limit;
  return over > 0 ? { dropped, over } : { dropped };
}
