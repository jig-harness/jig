import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { ForeignInstance, type ListenerStorageConfig } from "./connection.ts";
import { closeDatabase, untouched } from "./origin.ts";
import { migrateHub } from "./schema.ts";

/** Whether provisioning ran to its end: the file holds the instance row. An
 * absent or empty file, or one with a schema but no instance row, is not. */
export function isProvisioned(databasePath: string): boolean {
  let size: number;
  try {
    size = statSync(databasePath).size;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
  if (size === 0) return false;
  using db = new Database(databasePath, { readonly: true });
  return Boolean(
    db
      .query(
        "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='instance_root'",
      )
      .get() && db.query("SELECT 1 FROM instance_root WHERE singleton=1").get(),
  );
}

/** The recovery position the database last committed, read without changing
 * the file or its log. A database that no Hub has opened has none. */
export function storedPosition(databasePath: string) {
  using db = new Database(databasePath, { readonly: true });
  const row = db
    .query<{ fence: number; epoch: number; serial: number }, []>(
      "SELECT fence,epoch,serial FROM recovery_position WHERE singleton=1",
    )
    .get();
  return row ?? undefined;
}

/** Keep migration and identity checks in one transaction so even a schema
 * upgrade rolls back on a foreign database. A file that an earlier run left
 * empty, or migrated without its instance row, is finished here. */
export function provision({ databasePath, instance }: ListenerStorageConfig) {
  const known = untouched(databasePath);
  const db = new Database(databasePath, { create: true, readwrite: true });
  using _close = {
    [Symbol.dispose]: () => closeDatabase(db, databasePath, known),
  };
  db.exec("PRAGMA foreign_keys=ON");
  db.transaction(() => {
    migrateHub(db);
    const { instanceId, generation, manifestDigest } = instance;
    if (!db.query("SELECT 1 FROM instance_root WHERE singleton=1").get()) {
      db.run("INSERT INTO instance_root VALUES (1,?,?,?,0)", [
        instanceId,
        generation,
        manifestDigest,
      ]);
      db.run(
        "INSERT OR IGNORE INTO partition_head VALUES ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL)",
      );
    } else if (
      !db
        .query(
          "SELECT 1 FROM instance_root WHERE singleton=1 AND instance_id=? AND generation=? AND manifest_digest=?",
        )
        .get(instanceId, generation, manifestDigest)
    ) {
      throw new ForeignInstance();
    }
  }).immediate();
}

export function startupSnapshot(db: Database) {
  return db
    .transaction(() => ({
      schemaVersion: Number(
        db.query("PRAGMA main.user_version").values()[0]?.[0],
      ),
      quarantineEndsAtMs: Number(
        db
          .query("SELECT quarantine_until FROM instance_root WHERE singleton=1")
          .values()[0]?.[0],
      ),
      partitions: db
        .query<
          { p: string; applied_seq: bigint; entry_digest: string | null },
          []
        >("SELECT p,applied_seq,entry_digest FROM partition_head ORDER BY p")
        .all(),
    }))
    .deferred();
}
