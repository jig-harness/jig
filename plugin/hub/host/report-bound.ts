/**
 * The host outbox's byte bound. Receipts already leave the outbox once they
 * are older than the hub keeps them (`RECEIPT_RETENTION_MS`), and other
 * records after the general retention, but that bounds the outbox in time
 * only: its size follows how large receipts are and how many repositories
 * the host serves. Over `OUTBOX_BYTES` of record bodies, records are dropped,
 * the oldest first, in this order:
 *
 * 1. receipts the hub already acknowledged, which costs the hub nothing;
 * 2. receipts still waiting to be sent (staging has already put the ones
 *    numbered but not acknowledged back among them);
 * 3. current-state records (the line, launches, outcomes and the rest), which
 *    are staged again from their source while it still holds them.
 *
 * A receipt the bound drops is remembered as rejected, so its file is not
 * read and staged again on the next tick.
 */
import type { Database } from "bun:sqlite";
import type { ReportVolume } from "../../dispatch/receipts.ts";
import { rejectReceipt } from "./report-receipts.ts";

/** The most bytes of record bodies the host outbox keeps. */
export const OUTBOX_BYTES = 256 * 1024 * 1024;

interface Held {
  rowid: number;
  key: string;
  bytes: number;
  observedAt: number;
  /** The record's revision; null for a receipt still waiting for one. */
  revision: number | null;
}

/** One class of held records, the oldest first, and how to drop one. */
interface Tier {
  rows: string;
  drop: string;
  receipt: boolean;
  /** Whether `rows` takes the hub's acknowledgement. */
  acknowledged: boolean;
}

const TIERS: readonly Tier[] = [
  {
    rows: `SELECT rowid, key, octet_length(body) AS bytes, observed_at AS observedAt, revision
      FROM report_records WHERE kind = 'receipt' AND revision <= ?
      ORDER BY observed_at, rowid`,
    drop: "DELETE FROM report_records WHERE rowid = ?",
    receipt: true,
    acknowledged: true,
  },
  {
    rows: `SELECT rowid, key, octet_length(body) AS bytes, observed_at AS observedAt, NULL AS revision
      FROM report_receipts ORDER BY observed_at, rowid`,
    drop: "DELETE FROM report_receipts WHERE rowid = ?",
    receipt: true,
    acknowledged: false,
  },
  {
    rows: `SELECT rowid, key, octet_length(body) AS bytes, observed_at AS observedAt, revision
      FROM report_records WHERE kind <> 'receipt'
      ORDER BY observed_at, rowid`,
    drop: "DELETE FROM report_records WHERE rowid = ?",
    receipt: false,
    acknowledged: false,
  },
];

/** The bytes of record bodies the outbox holds, waiting receipts included. */
export function outboxBytes(outbox: Database): number {
  return (
    outbox
      .query<{ bytes: number }, []>(
        `SELECT (SELECT coalesce(sum(octet_length(body)), 0) FROM report_records) +
          (SELECT coalesce(sum(octet_length(body)), 0) FROM report_receipts) AS bytes`,
      )
      .get()?.bytes ?? 0
  );
}

/**
 * Drop records until the outbox holds at most `limit` bytes of bodies, in
 * the order the module states. Returns the records dropped before the hub
 * acknowledged them, and their bytes. Runs inside the staging transaction.
 */
export function boundOutbox(
  outbox: Database,
  acknowledgement: number,
  limit = OUTBOX_BYTES,
): ReportVolume {
  const dropped = { records: 0, bytes: 0 };
  let excess = outboxBytes(outbox) - limit;
  for (const tier of TIERS) {
    if (excess <= 0) break;
    const chosen: Held[] = [];
    const rows = outbox.query<Held, number[]>(tier.rows);
    for (const row of rows.iterate(
      ...(tier.acknowledged ? [acknowledgement] : []),
    )) {
      chosen.push(row);
      excess -= row.bytes;
      if (excess <= 0) break;
    }
    const drop = outbox.query(tier.drop);
    for (const row of chosen) {
      drop.run(row.rowid);
      if (tier.receipt) rejectReceipt(outbox, row.key, row.observedAt);
      const unsent = row.revision === null || row.revision > acknowledgement;
      if (unsent) {
        dropped.records++;
        dropped.bytes += row.bytes;
      }
    }
  }
  return dropped;
}
