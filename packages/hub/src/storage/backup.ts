import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { type ListenerStorageConfig, verifyStored } from "./connection.ts";
import { copyDatabase } from "./copy.ts";
import { writeApplicationId } from "./origin.ts";
import { BACKUP_APPLICATION_ID } from "./version.ts";

function sync(path: string) {
  const file = openSync(path, "r");
  fsyncSync(file);
  closeSync(file);
}

/** Copy the committed state to a new file that `check` accepts. The Hub may
 * keep serving. */
export async function writeBackup(
  config: ListenerStorageConfig,
  target: string,
  check: (copy: ListenerStorageConfig) => Promise<unknown>,
) {
  verifyStored(config);
  const partial = `${target}.${randomUUID()}.partial`;
  try {
    copyDatabase(config.databasePath, partial);
    const copy = { ...config, databasePath: partial };
    verifyStored(copy);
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
