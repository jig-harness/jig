/**
 * Expiry: remove sanitized bytes once the declared retention has passed,
 * and keep provenance. Bundles hold every long text (snapshots, excerpts,
 * claims, recommendations, judge reasons); digests, references, decisions,
 * dispositions, costs and dates stay in their own rows.
 *
 * Order matters. Under the write lock, which every report is written under
 * too, the report files and any temporary copy go first, so no copy of the
 * text outlives the database's. The bytes are cleared in the same transaction
 * and overwritten, since the store keeps `secure_delete` on from its first
 * write. The write-ahead log is then truncated, so no older page image keeps
 * them. When the log cannot be truncated (another connection holds it) the
 * result says so. The latest cutoff is kept, in the same transaction, so no
 * writer stores bytes dated at or before it afterwards: not a replay, a late
 * arrival or a process writing while the log is emptied.
 */
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { join } from "node:path";
import { isoFromMs } from "../../../plugin/shared/time.ts";
import { DATABASE_FILE } from "./location.ts";

export interface ExpiryResult {
  expiredBundles: number;
  /** False when the write-ahead log could not be truncated. */
  walTruncated: boolean;
}

const DAY_MS = 86_400_000;

/** A hundred years: past it a number is a mistake. */
export const MAX_RETENTION_DAYS = 36_500;

/** The instant at or before which bytes expire, or null for an unusable retention. */
export function retentionCutoff(
  asOfMs: number,
  retentionDays: number,
): string | null {
  return Number.isInteger(retentionDays) &&
    retentionDays >= 0 &&
    retentionDays <= MAX_RETENTION_DAYS
    ? isoFromMs(asOfMs - retentionDays * DAY_MS)
    : null;
}

/**
 * Clear the bytes of bundles older than the retention and keep the cutoff;
 * returns how many. The caller holds the write transaction.
 */
export function clearExpired(
  db: Database,
  asOfMs: number,
  cutoff: string,
): number {
  const cleared = db
    .query(
      "UPDATE bundles SET content = NULL, expired_at = ? WHERE content IS NOT NULL AND at <= ?",
    )
    .run(isoFromMs(asOfMs), cutoff).changes;
  if (cleared > 0) db.run("UPDATE store_meta SET revision = revision + 1");
  db.query(
    `UPDATE store_meta SET expired_through = ?, expired_at = ?
     WHERE expired_through IS NULL OR expired_through < ?`,
  ).run(cutoff, isoFromMs(asOfMs), cutoff);
  return cleared;
}

/**
 * Checkpoint and truncate the log; whether it is known to be empty afterwards.
 * Throws when the log cannot be emptied or looked at for another reason than
 * a connection that holds it.
 */
export function truncateLog(db: Database, dir: string): boolean {
  // A connection that holds the log keeps it from shrinking, which shows below.
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const log = statSync(join(dir, `${DATABASE_FILE}-wal`), {
    throwIfNoEntry: false,
  });
  return log === undefined || log.size === 0;
}
