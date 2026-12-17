/**
 * Empties a database's write-ahead log once sanitized text has been cleared
 * from it, and says whether the log is known to be empty afterwards.
 *
 * SQLite keeps every recent page image in the log, so clearing a row does not
 * remove the text from the disk while the log still holds its earlier pages.
 * Callers hold the database's write lock. `PRAGMA wal_checkpoint(TRUNCATE)`
 * checkpoints and shrinks the log; a connection that still holds it keeps it
 * from shrinking, which the size below shows. A path that cannot be looked at
 * throws, so the caller reports a failure rather than an empty log.
 */
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";

/**
 * Checkpoint and truncate the log of the database at `path`; whether it is
 * known to be empty afterwards. Throws when the log cannot be emptied or
 * looked at for another reason than a connection that holds it.
 */
export function truncateLog(db: Database, path: string): boolean {
  // A connection that holds the log keeps it from shrinking, which shows below.
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const log = statSync(`${path}-wal`, { throwIfNoEntry: false });
  return log === undefined || log.size === 0;
}
