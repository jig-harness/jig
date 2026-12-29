// Scope: copying the database, at full speed or beside a Hub that serves.
import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { readAlone } from "./alone.ts";
import { HubStorageError, LOCK_WAIT_MS, sqliteResult } from "./connection.ts";
import { disk } from "./disk-flush.ts";
import { openToRead } from "./origin.ts";

/** Copy the committed state to a new private file. A Hub may keep serving.
 * `alone` leaves out a log beside the file that is not its own. */
export function copyDatabase(
  databasePath: string,
  target: string,
  alone = false,
  waitMs?: number,
) {
  closeSync(openSync(target, "wx", 0o600));
  const copy = (db: Database) => db.run("VACUUM INTO ?", [target]);
  if (alone) {
    readAlone(databasePath, copy);
    return;
  }
  using db = openToRead(databasePath, waitMs);
  copy(db);
}

/** How a copy goes easy on the disk that it shares with a Hub. */
export interface CopyPace {
  readonly bytesPerSecond: number;
}

/** The disk has too little room for a copy. The database is not at fault. */
export class ShortDisk extends HubStorageError {
  constructor(cause?: unknown) {
    super("storage-error", "No room for a copy of the database", { cause });
  }
}

const STEP_BYTES = 4 * 1024 * 1024;
/** What a copy leaves free: a Hub on the same disk pauses when that is full. */
const SPARE_BYTES = 256 * 1024 * 1024;
const SQLITE_FULL = 13;

/** Copy the committed state to a new private file in steps, and let the disk
 * finish each step before the next. A copy at full speed fills memory faster
 * than a disk takes it, and every commit of the Hub then waits behind it.
 *
 * One read stays open over all steps. SQLite would otherwise begin again after
 * each commit of the Hub, and never end beside one that keeps writing. The
 * Hub's log grows until the copy ends, as beside any long read.
 *
 * Bun makes all steps in one call, which holds this thread to its end, so only
 * a program of its own may copy like this. A signal ends that program at once. */
export async function copyPaced(
  databasePath: string,
  target: string,
  { bytesPerSecond }: CopyPace,
  waitMs = LOCK_WAIT_MS,
) {
  const file = openSync(target, "wx", 0o600);
  const requireRoom = (bytes: number) => {
    if (disk.free(dirname(target)) < bytes + SPARE_BYTES) throw new ShortDisk();
  };
  try {
    using source = new DatabaseSync(databasePath, { readOnly: true });
    source.exec(`PRAGMA busy_timeout=${waitMs}`);
    source.exec("BEGIN");
    // Only a read takes the state that the whole copy will have.
    source.prepare("SELECT 1 FROM sqlite_schema").get();
    const pragma = (name: string) =>
      Number(source.prepare(`PRAGMA ${name}`).get()?.[name]);
    const pageBytes = pragma("page_size");
    requireRoom(pragma("page_count") * pageBytes);
    let began = performance.now();
    await backup(source, target, {
      rate: Math.ceil(STEP_BYTES / pageBytes),
      progress({ remainingPages }) {
        requireRoom(remainingPages * pageBytes);
        disk.settle(file);
        const due = began + (STEP_BYTES / bytesPerSecond) * 1000;
        Bun.sleepSync(Math.max(0, due - performance.now()));
        began = performance.now();
      },
    });
  } catch (error) {
    if (((sqliteResult(error) ?? 0) & 0xff) === SQLITE_FULL)
      throw new ShortDisk(error);
    throw error;
  } finally {
    closeSync(file);
  }
  // The pages say that a log lies beside the file, as beside the Hub's own.
  using copy = new Database(target, { readwrite: true });
  copy.run("PRAGMA journal_mode=DELETE");
}
