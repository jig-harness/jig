import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import {
  DamagedDatabase,
  HubStorageError,
  type ListenerStorageConfig,
  storageFailure,
  verifyStored,
} from "./connection.ts";
import { copyDatabase } from "./copy.ts";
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

/** Copy the committed state to a new file that `check` accepts. The Hub may
 * keep serving. */
export async function writeBackup(
  config: ListenerStorageConfig,
  target: string,
  check: (copy: ListenerStorageConfig) => Promise<unknown>,
) {
  const partial = `${target}.${randomUUID()}.partial`;
  try {
    const copy = { ...config, databasePath: partial };
    try {
      requireValid(config);
      copyDatabase(config.databasePath, partial);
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
    rmSync(partial, { force: true });
  }
}
