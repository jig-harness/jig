// Scope: holding a recovery log in a file while no Hub has it open, so that the
// database beside it can change.
import { Database } from "bun:sqlite";
import { faultOf, locate } from "./sqlite-place.ts";

const LOOK = "SELECT 1 FROM main.sqlite_schema";

function look(db: Database) {
  using statement = db.prepare(LOOK);
  statement.get();
}

/** Let go of an exclusive lock and close. SQLite moves the write-ahead log into
 * the main file when the last connection that can write closes, and the log's
 * note would not fit that file then. So one that cannot write closes last. */
function closeUnfolded(db: Database, path: string) {
  if (db.inTransaction) db.run("ROLLBACK");
  db.run("PRAGMA locking_mode=NORMAL");
  using keeper = new Database(path, { readonly: true });
  // Another command that tries for the same lock keeps readers out for a moment.
  keeper.run("PRAGMA busy_timeout=2000");
  try {
    // The lock goes with the next read.
    look(db);
    look(keeper);
  } catch {
    // Someone else has the file, so this close is not the last one either.
  }
  db.close(true);
}

/** Run `work` while no other connection has the log open and none can open it.
 * A Hub keeps one from before it relies on its log until it ends, also while it
 * is frozen, and the log is then refused as busy. The files stay as they are. */
export async function whileLogIsFree<T>(
  given: string,
  work: () => Promise<T>,
): Promise<T> {
  const path = locate(given);
  const db = new Database(path, { readwrite: true, create: false });
  try {
    try {
      look(db);
      // SQLite gives this lock only to the one connection that is left.
      db.run("PRAGMA locking_mode=EXCLUSIVE");
      db.run("BEGIN EXCLUSIVE");
    } catch (error) {
      throw faultOf(error, path);
    }
    return await work();
  } finally {
    closeUnfolded(db, path);
  }
}
