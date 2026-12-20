import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
} from "node:fs";
import {
  HubStorageError,
  type ListenerStorageConfig,
  verifyStored,
} from "./connection.ts";
import { logIsStale } from "./origin.ts";
import { HUB_APPLICATION_ID } from "./version.ts";

// A backup names another application in its SQLite header, so no Hub opens it
// as a live database before the restore command has accepted it.
const backupApplicationId = 0x4a48424b; // JHBK

/** Read the mark from the file itself. A log left behind by the database that
 * the backup replaced would otherwise hide it. */
export function isBackup(databasePath: string): boolean {
  if (!existsSync(databasePath)) return false;
  const file = openSync(databasePath, "r");
  try {
    const id = Buffer.alloc(4);
    return (
      readSync(file, id, 0, 4, 68) === 4 &&
      id.readUInt32BE() === backupApplicationId
    );
  } finally {
    closeSync(file);
  }
}

function mark(databasePath: string, applicationId: number) {
  using db = new Database(databasePath, { readwrite: true });
  db.exec(
    `PRAGMA synchronous=FULL; PRAGMA application_id=${Math.trunc(applicationId)}`,
  );
}

/** Copy the committed state to a new file. The Hub may keep serving. */
export function writeBackup(config: ListenerStorageConfig, target: string) {
  verifyStored(config);
  if (existsSync(target))
    throw new HubStorageError("invalid-input", "The backup file exists");
  const partial = `${target}.partial`;
  rmSync(partial, { force: true });
  closeSync(openSync(partial, "wx", 0o600));
  try {
    {
      using db = new Database(config.databasePath, { readonly: true });
      db.run("VACUUM INTO ?", [partial]);
    }
    verifyStored({ ...config, databasePath: partial });
    mark(partial, backupApplicationId);
    const file = openSync(partial, "r");
    fsyncSync(file);
    closeSync(file);
    renameSync(partial, target);
  } finally {
    rmSync(partial, { force: true });
  }
}

/** Make the copy at the database path openable for a restore. */
export function admitCopy(config: ListenerStorageConfig) {
  const { databasePath } = config;
  if (isBackup(databasePath)) {
    // A backup has no log of its own.
    for (const suffix of ["-wal", "-shm"])
      rmSync(databasePath + suffix, { force: true });
    mark(databasePath, HUB_APPLICATION_ID);
  } else if (logIsStale(databasePath))
    throw new StaleDatabaseLog(
      "invalid-database",
      "The write-ahead log belongs to an earlier database",
    );
  verifyStored(config);
}

export class StaleDatabaseLog extends HubStorageError {}
