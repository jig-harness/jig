import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, rmSync, statSync } from "node:fs";
import { syncDirectory } from "../recovery-log/sqlite-place.ts";
import {
  contention,
  ForeignInstance,
  HubStorageError,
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

/** Another Hub holds the database open while provisioning needs to change it. */
export class DatabaseServing extends HubStorageError {
  readonly engine: "sqlite" | "postgres";

  constructor(engine: "sqlite" | "postgres", cause?: unknown) {
    super(
      "storage-error",
      engine === "sqlite"
        ? "Hub SQLite database is open in another program"
        : "Hub PostgreSQL database is held by a serving Hub",
      cause === undefined ? undefined : { cause },
    );
    this.engine = engine;
  }
}

/** Close `db` while a read-only handle stays open, so closing `db` cannot fold
 * an unsettled write-ahead log if the other program closed meanwhile. */
function closeUnfolded(db: Database, databasePath: string) {
  using keeper = new Database(databasePath, { readonly: true });
  using look = keeper.prepare("SELECT 1 FROM main.sqlite_schema");
  look.get();
  db.close();
}

/** Refuse while any other connection has the database open, before anything is
 * written. SQLite gives this lock only to the one connection that is left, and
 * lets go of it here. */
function requireAlone(db: Database, databasePath: string) {
  try {
    db.query("SELECT 1 FROM main.sqlite_schema").get();
    db.run("PRAGMA locking_mode=EXCLUSIVE");
    db.run("BEGIN EXCLUSIVE");
    db.run("PRAGMA locking_mode=NORMAL");
    db.run("ROLLBACK");
  } catch (error) {
    closeUnfolded(db, databasePath);
    throw error;
  }
}

export interface AloneOptions {
  readonly strict?: boolean;
  readonly foreignKeys?: boolean;
}

/** Run `work` inside an exclusive transaction after proving no other connection
 * has the database open and making any existing write-ahead log durable. No
 * other program can open or read the database between the lock and `COMMIT`. */
export function runAlone<T>(
  databasePath: string,
  work: (db: Database) => T,
  options?: AloneOptions,
): T {
  using db = new Database(databasePath, {
    readwrite: true,
    strict: options?.strict ?? false,
  });
  endStatements(db);
  requireAlone(db, databasePath);
  // This lets go of that lock: it holds a connection of its own, so that a disk
  // that fails here never ends in a fold. A Hub that opens the database meanwhile
  // waits for the write lock, and the bytes stay the same.
  settleLog(db, databasePath);
  // `PRAGMA foreign_keys` is a no-op inside an open transaction, so enable it
  // before `BEGIN EXCLUSIVE`.
  if (options?.foreignKeys) db.exec("PRAGMA foreign_keys=ON");
  // Reset `settleLog`'s wait so a Hub that opened the file meanwhile refuses
  // right away instead of stalling.
  db.run("PRAGMA busy_timeout=0");
  // A Hub that has the database open keeps this lock from being taken.
  db.run("PRAGMA locking_mode=EXCLUSIVE");
  let entered = false;
  const run = db.transaction(() => {
    entered = true;
    return work(db);
  });
  try {
    return run.exclusive();
  } catch (error) {
    if (!entered) closeUnfolded(db, databasePath);
    throw error;
  }
}

const UPGRADE_TRIES = 6;
const BACKOFF = new Int32Array(new SharedArrayBuffer(4));

/** Upgrade an already-provisioned database while holding the exclusive lock.
 * Returns `true` when another `provision` finished upgrading first. */
function upgradeOnce(
  databasePath: string,
  instance: ListenerStorageConfig["instance"],
): boolean {
  return runAlone(
    databasePath,
    (db) => {
      // Another provision may have finished upgrading between our read and the
      // exclusive lock; change nothing and verify read-only if so.
      if (
        Number(db.query("PRAGMA main.user_version").values()[0]?.[0]) ===
        HUB_SCHEMA_VERSION
      )
        return true;
      complete(db, instance);
      return false;
    },
    { foreignKeys: true },
  );
}

/** Verify an already-current database read-only, or upgrade an older one alone,
 * retrying briefly so concurrent `provision` runs serialize cleanly. */
function upgradeAlone(config: ListenerStorageConfig) {
  for (let attempt = 0; ; attempt += 1) {
    if (schemaVersion(config.databasePath) === HUB_SCHEMA_VERSION)
      return verifyStored(config);
    try {
      if (upgradeOnce(config.databasePath, config.instance))
        return verifyStored(config);
      return;
    } catch (error) {
      if (contention(error) === undefined) throw error;
      if (attempt + 1 >= UPGRADE_TRIES)
        throw new DatabaseServing("sqlite", error);
      // Brief random pause so concurrent `provision` upgrades serialize while a
      // serving Hub still refuses within a fraction of a second untouched.
      Atomics.wait(BACKOFF, 0, 0, 15 + Math.floor(Math.random() * 60));
    }
  }
}

/** Whether `provision` would change a database that a Hub may have served from,
 * because it has an earlier schema. Another instance's is refused. */
export function needsUpgrade(config: ListenerStorageConfig): boolean {
  const { databasePath, instance } = config;
  if (
    !isProvisioned(databasePath) ||
    schemaVersion(databasePath) >= HUB_SCHEMA_VERSION
  )
    return false;
  using db = openToRead(databasePath);
  const root = db
    .query<
      { instance_id: string; generation: number; manifest_digest: string },
      []
    >(
      "SELECT instance_id,generation,manifest_digest FROM instance_root WHERE singleton=1",
    )
    .get();
  if (
    root?.instance_id !== instance.instanceId ||
    root.generation < instance.generation ||
    root.manifest_digest !== instance.manifestDigest
  )
    throw new ForeignInstance();
  return true;
}

/** Make a new database, or finish one that an earlier run left empty or
 * migrated without its instance row. A complete one at this version is only
 * read, so a Hub that serves it is not disturbed; an upgrade refuses while
 * another program has the database open. */
export function provision(config: ListenerStorageConfig) {
  const { databasePath, instance } = config;
  // SQLite itself clears what a lost database left when it makes a new one.
  if (["", "-journal", "-wal"].every((name) => !isThere(databasePath + name)))
    create(config);
  if (isProvisioned(databasePath)) return upgradeAlone(config);
  using db = new Database(databasePath, { create: true, readwrite: true });
  endStatements(db);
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
