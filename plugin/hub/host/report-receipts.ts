/**
 * The tick receipts waiting in the host's report queue. A receipt is large
 * (tens to hundreds of kilobytes per repository) and one is written per
 * enrolled repository every tick, so numbering receipts as they are staged
 * would put a backlog of them ahead of every later record: the hub's view of
 * the line, the launches and the outcomes would wait behind receipts the hub
 * may no longer keep.
 *
 * So a receipt waits unnumbered in `report_receipts` and gets its revision
 * only when every numbered record before it is acknowledged, the newest
 * receipts first, one page at a time (`numberWaitingReceipts`). A fresh hello
 * returns a numbered but unacknowledged receipt to waiting
 * (`returnUnacknowledgedReceipts`), so newly staged current state goes ahead
 * of it; offline staging preserves its revision for a later acknowledgement.
 * A receipt observed longer ago than the hub keeps receipts
 * (`RECEIPT_RETENTION_MS`) is neither sent nor kept.
 *
 * A receipt sent again after it went back to waiting carries a higher
 * revision, which the hub stores over the copy it may already hold.
 */
import type { Database } from "bun:sqlite";
import { inTransaction } from "../../shared/records/db.ts";
import {
  REPORT_BYTES as MAX_BYTES,
  REPORT_LIMIT as MAX_RECORDS,
} from "../core/host-wire.ts";

/** The outbox migration that adds the waiting receipts and the indexes the queue's age reads use. */
export const WAITING_RECEIPTS_MIGRATION = `CREATE TABLE report_receipts (
  repository TEXT NOT NULL,
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (repository, key)
);
CREATE INDEX report_receipts_observed ON report_receipts (observed_at);
CREATE INDEX report_records_observed ON report_records (observed_at);
CREATE INDEX report_records_waiting ON report_records (revision, observed_at);`;

/**
 * The outbox migration that indexes receipts by run id, so a receipt file is
 * looked up one at a time, and keeps the run ids of receipt files rejected
 * for their size, so an unchanged oversized file is not read again.
 */
export const RECEIPT_LOOKUP_MIGRATION = `CREATE INDEX report_records_receipt_key ON report_records (key) WHERE kind = 'receipt';
CREATE INDEX report_receipts_key ON report_receipts (key);
CREATE TABLE report_rejected_receipts (
  key TEXT PRIMARY KEY,
  observed_at INTEGER NOT NULL
);`;

/**
 * The outbox migration that records a rejected receipt per repository and
 * run: a receipt file holds one row per repository, and a rejection — a row
 * dropped for the outbox's byte bound (`report-bound.ts`), a body too large
 * for a page — covers only the repository's own row, never its whole run. A
 * run another repository's row still holds is read again inside its settle
 * window, so the surviving row takes an amendment, and a hub reset replays
 * the dropped row (`report.ts`). It replaces the run-wide table above, which
 * a released copy still writes and reads alone.
 */
export const REJECTED_RECEIPT_REPOS_MIGRATION = `CREATE TABLE report_rejected_receipt_repos (
  repository TEXT NOT NULL,
  key TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (repository, key)
);`;

/**
 * The outbox migration that keeps the byte bound's loss accounting: receipts
 * dropped unsent stay counted here from the deletion until a receipt file
 * has recorded them (`report-bound.ts`), so a drain stopped between the two
 * still reports the loss. `reported_by` names the run whose receipt was
 * handed the count, and the accounting is cleared only once that file is
 * written.
 */
export const PENDING_DROP_MIGRATION = `CREATE TABLE report_pending_drop (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  records INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  reported_by TEXT
);`;

interface ReceiptCoverage {
  /** Every requested repository has a staged or rejected row for the run. */
  complete: boolean;
  /** A requested repository has a numbered or waiting row for the run. */
  staged: boolean;
}

/** Cover receipt reuse per repository: one repository's row must not hide
 * another's when the effective reporting scope grows back during an outage. */
export function receiptCoverage(
  outbox: Database,
  runId: string,
  repositories: ReadonlySet<string>,
): ReceiptCoverage {
  const staged = new Set(
    outbox
      .query<{ repository: string }, [string]>(
        `SELECT repository FROM report_records WHERE kind = 'receipt' AND key = ?1
        UNION SELECT repository FROM report_receipts WHERE key = ?1`,
      )
      .all(runId)
      .map(({ repository }) => repository),
  );
  const rejected = new Set(
    outbox
      .query<{ repository: string }, [string]>(
        "SELECT repository FROM report_rejected_receipt_repos WHERE key = ?",
      )
      .all(runId)
      .map(({ repository }) => repository),
  );
  let complete = true;
  let anyStaged = false;
  for (const repository of repositories) {
    const held = staged.has(repository);
    anyStaged ||= held;
    if (!held && !rejected.has(repository)) complete = false;
  }
  return { complete, staged: anyStaged };
}

/** Whether one repository's row of a receipt file was rejected for its size or dropped for the outbox's byte bound. */
function receiptRejected(
  outbox: Database,
  repository: string,
  runId: string,
): boolean {
  return (
    outbox
      .query(
        "SELECT 1 FROM report_rejected_receipt_repos WHERE repository = ? AND key = ?",
      )
      .get(repository, runId) !== null
  );
}

/** Remember one repository's row of a receipt file rejected for its size or dropped for the outbox's byte bound. */
export function rejectReceipt(
  outbox: Database,
  repository: string,
  runId: string,
  observedAt: number,
): void {
  outbox
    .query(
      "INSERT OR REPLACE INTO report_rejected_receipt_repos (repository, key, observed_at) VALUES (?, ?, ?)",
    )
    .run(repository, runId, observedAt);
}

/**
 * Drop receipts observed before `cutoff`, numbered or waiting, and waiting
 * receipts of repositories outside `scope` (a JSON array). Returns how many
 * receipts were dropped for their age before the hub acknowledged them.
 */
export function expireReceipts(
  outbox: Database,
  cutoff: number,
  scope: string,
  acknowledgement: number,
): number {
  const unsent =
    outbox
      .query<{ count: number }, [number, number]>(`SELECT count(*) AS count
      FROM report_records WHERE kind = 'receipt' AND observed_at < ? AND revision > ?`)
      .get(cutoff, acknowledgement)?.count ?? 0;
  outbox
    .query(
      "DELETE FROM report_records WHERE kind = 'receipt' AND observed_at < ?",
    )
    .run(cutoff);
  outbox
    .query("DELETE FROM report_rejected_receipt_repos WHERE observed_at < ?")
    .run(cutoff);
  const waiting = outbox
    .query("DELETE FROM report_receipts WHERE observed_at < ?")
    .run(cutoff).changes;
  outbox
    .query(
      "DELETE FROM report_receipts WHERE repository NOT IN (SELECT value FROM json_each(?))",
    )
    .run(scope);
  return unsent + waiting;
}

/** Put the receipts numbered after `acknowledgement` back among the waiting ones. */
export function returnUnacknowledgedReceipts(
  outbox: Database,
  acknowledgement: number,
): void {
  outbox
    .query(`INSERT INTO report_receipts (repository, key, body, observed_at)
    SELECT repository, key, body, observed_at FROM report_records
    WHERE kind = 'receipt' AND revision > ?
    ON CONFLICT (repository, key) DO NOTHING`)
    .run(acknowledgement);
  outbox
    .query("DELETE FROM report_records WHERE kind = 'receipt' AND revision > ?")
    .run(acknowledgement);
}

/**
 * Stage one repository's receipt to wait for its revision, unless the outbox
 * already holds the same body under a revision, or a rejection covers the
 * row — one dropped for the byte bound or too large for a page — so a file
 * read for another repository's amendment does not stage it again. Returns
 * whether it was written.
 */
export function stageReceipt(
  outbox: Database,
  repository: string,
  key: string,
  body: string,
  observedAt: number,
): boolean {
  if (receiptRejected(outbox, repository, key)) return false;
  const numbered = outbox
    .query<{ same: number }, [string, string, string]>(`SELECT body = ? AS same
    FROM report_records WHERE repository = ? AND kind = 'receipt' AND key = ?`)
    .get(body, repository, key);
  if (numbered?.same === 1) return false;
  return (
    outbox
      .query(`INSERT INTO report_receipts (repository, key, body, observed_at)
      VALUES (?, ?, ?, ?) ON CONFLICT (repository, key) DO UPDATE SET
        body = excluded.body, observed_at = excluded.observed_at
      WHERE excluded.body <> report_receipts.body`)
      .run(repository, key, body, observedAt).changes > 0
  );
}

interface WaitingReceipt {
  repository: string;
  key: string;
  body: string;
}

/** A receipt's size on the wire, as a record of a report page. */
function wireBytes(row: WaitingReceipt, revision: number): number {
  const shell = JSON.stringify({
    repository: row.repository,
    kind: "receipt",
    key: row.key,
    generation: 0,
    revision,
    body: null,
  });
  return Buffer.byteLength(shell) - "null".length + Buffer.byteLength(row.body);
}

/** What numbering the waiting receipts did. */
export interface Numbered {
  numbered: number;
  /** Whether a receipt too large for any page was dropped. */
  oversized: boolean;
}

/**
 * Number the newest waiting receipts that fit one page, after every revision
 * already staged. A receipt too large for any page on its own is dropped,
 * so it never stands before the older receipts.
 */
export function numberWaitingReceipts(
  outbox: Database,
  incarnation: string,
): Numbered {
  return inTransaction(outbox, () => {
    const state = outbox
      .query<{ revision: number }, []>(
        "SELECT revision FROM report_state WHERE id = 1",
      )
      .get();
    if (state === null) return { numbered: 0, oversized: false };
    const empty = Buffer.byteLength(
      JSON.stringify({ incarnation, records: [] }),
    );
    let bytes = empty;
    const chosen: WaitingReceipt[] = [];
    const tooLarge: WaitingReceipt[] = [];
    const rows = outbox.query<
      WaitingReceipt,
      [number]
    >(`SELECT repository, key, body
      FROM report_receipts ORDER BY observed_at DESC, repository, key LIMIT ?`);
    for (const row of rows.iterate(MAX_RECORDS)) {
      const size = wireBytes(row, state.revision + chosen.length + 1);
      if (empty + size > MAX_BYTES) {
        tooLarge.push(row);
        continue;
      }
      const added = size + (chosen.length > 0 ? 1 : 0);
      if (bytes + added > MAX_BYTES) break;
      bytes += added;
      chosen.push(row);
    }
    const promote = outbox.query(`INSERT INTO report_records
      (repository, kind, key, generation, revision, body, observed_at)
      SELECT repository, 'receipt', key, 0, ?, body, observed_at
      FROM report_receipts WHERE repository = ? AND key = ?
      ON CONFLICT (repository, kind, key) DO UPDATE SET
        generation = excluded.generation, revision = excluded.revision,
        body = excluded.body, observed_at = excluded.observed_at`);
    const remove = outbox.query(
      "DELETE FROM report_receipts WHERE repository = ? AND key = ?",
    );
    for (const { repository, key } of tooLarge) remove.run(repository, key);
    let revision = state.revision;
    for (const { repository, key } of chosen) {
      revision++;
      promote.run(revision, repository, key);
      remove.run(repository, key);
    }
    outbox
      .query("UPDATE report_state SET revision = ? WHERE id = 1")
      .run(revision);
    return { numbered: chosen.length, oversized: tooLarge.length > 0 };
  });
}

/** The records still waiting for the hub after `acknowledgement`, receipts not yet numbered included. */
export function waitingRecords(
  outbox: Database,
  acknowledgement: number,
): number {
  const numbered =
    outbox
      .query<{ count: number }, [number]>(
        "SELECT count(*) AS count FROM report_records WHERE revision > ?",
      )
      .get(acknowledgement)?.count ?? 0;
  const receipts =
    outbox
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM report_receipts",
      )
      .get()?.count ?? 0;
  return numbered + receipts;
}
