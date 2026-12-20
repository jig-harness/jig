import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, rmSync } from "node:fs";
import { type ListenerStorageConfig, verifyStored } from "./connection.ts";
import { writeApplicationId } from "./origin.ts";
import { BACKUP_APPLICATION_ID } from "./version.ts";

/** Copy the committed state to a new file that `check` accepts. The Hub may
 * keep serving. */
export async function writeBackup(
  config: ListenerStorageConfig,
  target: string,
  check: (copy: ListenerStorageConfig) => Promise<void>,
) {
  verifyStored(config);
  const partial = `${target}.${randomUUID()}.partial`;
  closeSync(openSync(partial, "wx", 0o600));
  try {
    {
      using db = new Database(config.databasePath, { readonly: true });
      db.run("VACUUM INTO ?", [partial]);
    }
    const copy = { ...config, databasePath: partial };
    verifyStored(copy);
    await check(copy);
    const file = openSync(partial, "r");
    fsyncSync(file);
    closeSync(file);
    writeApplicationId(partial, BACKUP_APPLICATION_ID);
    // Unlike a rename, a link never replaces a file that exists.
    linkSync(partial, target);
  } finally {
    rmSync(partial, { force: true });
  }
}
