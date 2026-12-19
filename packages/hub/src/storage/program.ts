import { Database } from "bun:sqlite";
import { HubStorageError, type ListenerStorageConfig } from "./connection.ts";
import { migrateHub } from "./schema.ts";

/** Keep migration and identity checks in one transaction so even a schema
 * upgrade rolls back on a foreign database. Only a fresh file gets rows. */
export function provision({ databasePath, instance }: ListenerStorageConfig) {
  using db = new Database(databasePath, { create: true, readwrite: true });
  db.exec("PRAGMA foreign_keys=ON");
  db.transaction(() => {
    const fresh = !db.query("SELECT 1 FROM main.sqlite_schema LIMIT 1").get();
    migrateHub(db);
    const { instanceId, generation, manifestDigest } = instance;
    if (fresh) {
      db.run("INSERT INTO instance_root VALUES (1,?,?,?,0)", [
        instanceId,
        generation,
        manifestDigest,
      ]);
      db.run(
        "INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL)",
      );
    } else if (
      !db
        .query(
          "SELECT 1 FROM instance_root WHERE singleton=1 AND instance_id=? AND generation=? AND manifest_digest=?",
        )
        .get(instanceId, generation, manifestDigest)
    ) {
      throw new HubStorageError("invalid-database", "Foreign database");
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
