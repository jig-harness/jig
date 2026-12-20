import type { Database } from "bun:sqlite";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { HubStorageError } from "./connection.ts";
import { HUB_APPLICATION_ID } from "./version.ts";

// A backup and a crashed database can hold exactly the same rows, so nothing
// inside the database can tell them apart. These files' own records can. The
// independent log keeps the identity of the file the Hub last opened. Beside
// the database, a stop record keeps the state its last close left behind.

const stat = (path: string) =>
  statSync(path, { bigint: true, throwIfNoEntry: false });

const stopRecord = (databasePath: string) => `${databasePath}-stopped`;

/** The identity of the database file. Writing to the file keeps it, and
 * replacing the file changes it, even where the inode number is reused. */
export function databaseFile(databasePath: string): string {
  const { ino, birthtimeNs } = statSync(databasePath, { bigint: true });
  return `${ino}:${birthtimeNs}`;
}

/** The file and its last change. No copy over the file can set this back. */
function stamp(databasePath: string): string {
  const { ctimeNs, size } = statSync(databasePath, { bigint: true });
  return `${databaseFile(databasePath)}:${ctimeNs}:${size}\n`;
}

function logFollowsDatabase(databasePath: string): boolean {
  const log = stat(`${databasePath}-wal`);
  const database = stat(databasePath);
  return Boolean(log?.size && database && log.ctimeNs > database.ctimeNs);
}

/** Whether a write-ahead log lies beside a database file changed after it. */
export function logIsStale(databasePath: string): boolean {
  return (
    Boolean(stat(`${databasePath}-wal`)?.size) &&
    !logFollowsDatabase(databasePath)
  );
}

/** Whether only the Hub has written to this file since it last opened it.
 * After a crash the write-ahead log is still there and is the newer file.
 * After a clean stop the stop record matches. Anything else is unclear. */
export function untouched(databasePath: string): boolean {
  if (!stat(databasePath)) return false;
  if (logFollowsDatabase(databasePath)) return true;
  try {
    return (
      readFileSync(stopRecord(databasePath), "utf8") === stamp(databasePath)
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

/** Follow the file while this process serves it. Only its own commits may
 * change the file. A copy written over it is seen before the next decision. */
export function watchDatabase(databasePath: string) {
  let known = stamp(databasePath);
  const unchanged = () =>
    Boolean(stat(databasePath)) && stamp(databasePath) === known;
  return {
    unchanged,
    commit(sqlite: Database) {
      // The copy can arrive while a decision waits for the independent log.
      if (!unchanged())
        throw new HubStorageError(
          "invalid-database",
          "The Hub database file was replaced",
        );
      commit(sqlite, databasePath);
      known = stamp(databasePath);
    },
  };
}

/** Commit, and keep the write-ahead log the newer file. A checkpoint inside
 * the commit writes the database last, as replacing it would. File times have
 * a resolution of a few milliseconds, so wait for the next one. */
export function commit(sqlite: Database, databasePath: string) {
  sqlite.run("COMMIT");
  try {
    for (let i = 0; i < 20 && !logFollowsDatabase(databasePath); i += 1) {
      Bun.sleepSync(1);
      // Setting the same header value still writes a page, unlike a row.
      sqlite.run(`PRAGMA main.application_id=${HUB_APPLICATION_ID}`);
    }
  } catch {
    // The decision is committed. At worst the next start asks for a restore.
  }
}

/** Close the database. For a known file, finish the checkpoint first: the
 * driver can put off its own until it releases the last statement, which would
 * change the file after its stop record. A failure to record fails closed. */
export function closeDatabase(
  sqlite: Database,
  databasePath: string,
  known: boolean,
) {
  try {
    if (known)
      sqlite.run("PRAGMA busy_timeout=1000; PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    sqlite.close();
  }
  if (!known) return;
  const file = openSync(stopRecord(databasePath), "w", 0o600);
  try {
    writeSync(file, stamp(databasePath));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}
