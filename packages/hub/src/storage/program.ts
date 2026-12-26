import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, rmSync, statSync } from "node:fs";
import { syncDirectory } from "../recovery-log/sqlite-place.ts";
import {
  ForeignInstance,
  type ListenerStorageConfig,
  settleLog,
  verifyStored,
} from "./connection.ts";
import { inspectDatabase, openToRead } from "./origin.ts";
import { migrateHub } from "./schema.ts";
import { endStatements } from "./statements.ts";
import { HUB_SCHEMA_VERSION } from "./version.ts";

/** Whether provisioning ran to its end: the file holds the instance row. An
 * absent or empty file, or one with a schema but no instance row, is not. */
export function isProvisioned(databasePath: string, waitMs?: number): boolean {
  let size: number;
  try {
    size = statSync(databasePath).size;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
  if (size === 0) return false;
  using db = openToRead(databasePath, waitMs);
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
  using db = openToRead(databasePath);
  return !db.query("SELECT 1 FROM partition_head WHERE applied_seq>0").get();
}

function schemaVersion(databasePath: string): number {
  using db = openToRead(databasePath);
  return Number(db.query("PRAGMA main.user_version").values()[0]?.[0]);
}

/** Keep migration and identity checks in one transaction so even a schema
 * upgrade rolls back on a foreign database. */
function complete(db: Database, instance: ListenerStorageConfig["instance"]) {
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
          "SELECT 1 FROM instance_root WHERE singleton=1 AND instance_id=? AND generation>=? AND manifest_digest=?",
        )
        .get(instanceId, generation, manifestDigest)
    ) {
      throw new ForeignInstance();
    }
  }).immediate();
}

const isThere = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Make a new database beside its path and link it into place when it is whole.
 * It keeps a write-ahead log from the start, so the first start has no journal
 * to roll back either: a reader cannot do that, and would refuse the file. A
 * kill leaves at most a draft, which nothing opens. Of several processes that
 * do this one wins. */
function create({ databasePath, instance }: ListenerStorageConfig) {
  const draft = `${databasePath}-draft-${randomUUID()}`;
  try {
    {
      using db = new Database(draft, { create: true, readwrite: true });
      endStatements(db);
      complete(db, instance);
      // The rows are in the main file by now. This changes only its header.
      db.run("PRAGMA journal_mode=WAL");
    }
    // Unlike a rename, a link never replaces a file that exists.
    linkSync(draft, databasePath);
  } catch (error) {
    if (!isThere(databasePath)) throw error;
  } finally {
    for (const suffix of ["", "-journal", "-wal", "-shm"])
      rmSync(draft + suffix, { force: true });
  }
  syncDirectory(databasePath);
}

/** Make a new database, or finish one that an earlier run left empty or
 * migrated without its instance row. A complete one is only read, so a Hub that
 * serves it is not disturbed. */
export function provision(config: ListenerStorageConfig) {
  const { databasePath, instance } = config;
  // SQLite itself clears what a lost database left when it makes a new one.
  if (["", "-journal", "-wal"].every((name) => !isThere(databasePath + name)))
    create(config);
  const upgrades = isProvisioned(databasePath);
  if (upgrades && schemaVersion(databasePath) === HUB_SCHEMA_VERSION)
    return verifyStored(config);
  using db = new Database(databasePath, { create: true, readwrite: true });
  if (upgrades) settleLog(db, databasePath);
  complete(db, instance);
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
