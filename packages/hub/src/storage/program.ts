import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  ForeignInstance,
  type ListenerStorageConfig,
  verifyStored,
} from "./connection.ts";
import { inspectDatabase } from "./origin.ts";
import { migrateHub } from "./schema.ts";
import {
  repairTrackerAssignees,
  trackerAssigneesOutdated,
} from "./tracker-assignees.ts";
import { HUB_SCHEMA_VERSION } from "./version.ts";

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

/** Whether no Hub has ever served from this database, so it holds nothing that
 * a recovery log would have to repeat. */
export function isUnused(databasePath: string): boolean {
  if (inspectDatabase(databasePath).progress.fence > 0) return false;
  using db = new Database(databasePath, { readonly: true });
  return !db.query("SELECT 1 FROM partition_head WHERE applied_seq>0").get();
}

function schemaVersion(databasePath: string): number {
  using db = new Database(databasePath, { readonly: true });
  return Number(db.query("PRAGMA main.user_version").values()[0]?.[0]);
}

/** Repair what an older release wrote while it knew no tracker id column.
 * A consistent database is only read, so a Hub that serves it is not
 * disturbed. */
function repairProvisioned(databasePath: string) {
  using check = new Database(databasePath, { readonly: true, strict: true });
  if (!trackerAssigneesOutdated(drizzle(check))) return;
  using db = new Database(databasePath, { readwrite: true, strict: true });
  db.exec("PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON");
  db.transaction(() => {
    repairTrackerAssignees(drizzle(db));
  }).immediate();
}

/** Keep migration and identity checks in one transaction so even a schema
 * upgrade rolls back on a foreign database. A file that an earlier run left
 * empty, or migrated without its instance row, is finished here. A complete
 * one is only read unless an older release left a tracker assignee id behind,
 * so a Hub that serves it is not disturbed. */
export function provision(config: ListenerStorageConfig) {
  const { databasePath, instance } = config;
  if (
    isProvisioned(databasePath) &&
    schemaVersion(databasePath) === HUB_SCHEMA_VERSION
  ) {
    verifyStored(config);
    repairProvisioned(databasePath);
    return;
  }
  using db = new Database(databasePath, { create: true, readwrite: true });
  db.exec("PRAGMA foreign_keys=ON");
  db.transaction(() => {
    migrateHub(db);
    repairTrackerAssignees(drizzle(db));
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
          "SELECT 1 FROM instance_root WHERE singleton=1 AND instance_id=? AND generation>=? AND manifest_digest=?",
        )
        .get(instanceId, generation, manifestDigest)
    ) {
      throw new ForeignInstance();
    }
  }).immediate();
}

function rootState(db: Database) {
  const [quarantineEndsAtMs, authorityGeneration] = (
    db
      .query(
        "SELECT quarantine_until,generation FROM instance_root WHERE singleton=1",
      )
      .values()[0] ?? []
  ).map(Number);
  return {
    quarantineEndsAtMs: quarantineEndsAtMs ?? Number.NaN,
    authorityGeneration: authorityGeneration ?? Number.NaN,
  };
}

export function startupSnapshot(db: Database) {
  return db
    .transaction(() => ({
      schemaVersion: Number(
        db.query("PRAGMA main.user_version").values()[0]?.[0],
      ),
      ...rootState(db),
      partitions: db
        .query<
          { p: string; applied_seq: bigint; entry_digest: string | null },
          []
        >("SELECT p,applied_seq,entry_digest FROM partition_head ORDER BY p")
        .all(),
    }))
    .deferred();
}
