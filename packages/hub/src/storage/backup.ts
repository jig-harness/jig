import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  DamagedDatabase,
  HubStorageError,
  type ListenerStorageConfig,
  storageFailure,
  verifyStored,
} from "./connection.ts";
import { copyPaced } from "./copy.ts";
import { openToRead, writeApplicationId } from "./origin.ts";
import { BACKUP_APPLICATION_ID } from "./version.ts";

function sync(path: string) {
  const file = openSync(path, "r");
  fsyncSync(file);
  closeSync(file);
}

/** Refuse a copy whose pages or indexes do not fit each other. The copy takes
 * such an index over from the database as it is, and no start looks for it. */
function requireWhole(path: string) {
  using db = openToRead(path);
  using check = db.prepare("PRAGMA integrity_check(1)");
  const [found] = check.values()[0] ?? [];
  if (found !== "ok") throw new DamagedDatabase(`integrity_check: ${found}`);
}

/** Refuse a database that no Hub may open. Rows seem to refer to nothing when an
 * index misses a key, so look for damage before that is the answer. */
function requireValid(config: ListenerStorageConfig) {
  try {
    verifyStored(config);
  } catch (error) {
    if (error instanceof HubStorageError && error.code === "invalid-database")
      requireWhole(config.databasePath);
    throw error;
  }
}

const UNFINISHED = "hub-backup-unfinished-";
const COPY = "hub.sqlite";

/** Mark a folder as in use until this process ends, however it ends. */
function hold(folder: string) {
  const lock = new Database(join(folder, "lock"), { create: true });
  try {
    lock.run("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

/** Remove what backups to this folder left when they were killed. One without
 * a copy may be about to begin, and one that is held still works. */
function removeUnfinished(folder: string) {
  for (const name of readdirSync(folder)) {
    const left = join(folder, name);
    if (!name.startsWith(UNFINISHED) || !existsSync(join(left, COPY))) continue;
    try {
      hold(left).close();
      rmSync(left, { recursive: true, force: true });
    } catch {
      // Another backup works there, or another account left it.
    }
  }
}

/** Copy the committed state to a new file that `check` accepts. The Hub may
 * keep serving, and `copyPace` limits what its disk has to take. */
export async function writeBackup(
  config: ListenerStorageConfig,
  target: string,
  check: (copy: ListenerStorageConfig) => Promise<unknown>,
) {
  removeUnfinished(dirname(target));
  const folder = mkdtempSync(join(dirname(target), UNFINISHED));
  const partial = join(folder, COPY);
  try {
    using _held = hold(folder);
    const copy = { ...config, databasePath: partial };
    try {
      requireValid(config);
      await copyPaced(
        config.databasePath,
        partial,
        config.copyPace ?? { bytesPerSecond: Number.POSITIVE_INFINITY },
      );
      requireWhole(partial);
      verifyStored(copy);
    } catch (error) {
      // SQLite can refuse a damaged page before anything reports it.
      throw storageFailure(error);
    }
    await check(copy);
    sync(partial);
    writeApplicationId(partial, BACKUP_APPLICATION_ID);
    // Unlike a rename, a link never replaces a file that exists.
    linkSync(partial, target);
    sync(dirname(target));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
