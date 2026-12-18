/**
 * One component's SQLite database on the machine (`bun:sqlite`): how it is
 * opened, how its schema moves forward, and which plugin copies may read it.
 *
 * Each component that keeps machine records in SQLite (the dispatcher's
 * `dispatch/lib/state.ts`, the drive's `skills/drive-pr/scripts/lib/state/db.ts`)
 * opens its own database through `openDatabase`, never one shared by all, so a
 * component's migration never waits on another's. Every connection runs in
 * write-ahead-log mode, so a reader never waits on a writer; waits up to
 * `BUSY_MS` for another connection's transaction to end; and enforces foreign
 * keys. A new database's directory is created owner-only (`0700`) and the file
 * itself `0600`.
 *
 * **Versions.** A schema is a list of migrations: entry `i` moves the schema
 * from version `i` to `i + 1`, and a new database runs them all, in one
 * transaction, under SQLite's write lock (two copies opening a database at
 * once migrate it once). A change to a schema adds an entry and never edits
 * one a released plugin ran. The version is `PRAGMA user_version`.
 * Migration digests distinguish histories at the same version. Legacy
 * databases are structurally verified before a baseline is recorded; that
 * baseline does not prove which SQL or data changes previously ran.
 *
 * **The minimum reader.** A database also records, in its `db_meta` row, the
 * lowest schema version a reader must know to use it. Each migration declares
 * whether it is `additive`: it only adds a table, an index, or a column with a
 * default, so a copy that knows the version before it still reads and writes
 * everything it knows. The minimum reader of version N is the highest version
 * at or below N whose migration was not additive (the first migration, which
 * creates the schema, never is). So a plugin copy one release behind keeps
 * using a database a newer copy migrated additively, ignoring what it does not
 * know and running no migration of its own, and refuses one only when the
 * schema needs a reader newer than itself, naming both versions. A meta row
 * written for another version than the database is at says nothing about it,
 * and neither does a missing one (a database written before minimum readers
 * were recorded): the minimum reader is then the database's own version, so
 * only a copy that knows that version reads it.
 *
 * **Named columns past the minimum reader.** One kind of caller may still
 * use a database whose minimum reader is newer than its copy:
 * `openKnownColumns`, for a caller that reads and writes only the columns it
 * names. It opens the database as `openDatabase` does and, where that
 * refuses a newer schema, uses it as it is (never migrated, its meta row
 * left as the newer copy wrote it) when the database's migration history
 * starts with this copy's and every named column is still in it; otherwise
 * the refusal stands. The check sees only that each named column is still
 * there: a step that removes or renames one refuses that caller as it
 * refuses any other, while one that keeps a column's name but changes what it
 * holds, or adds a constraint this copy's writes break, is not detected. So a
 * non-additive step keeps every such caller working only when it leaves the
 * named columns as they are, in name and in meaning.
 *
 * **A reader from a newer copy.** A process that only reads opens the
 * database through `openReader`. It migrates the database only across
 * additive steps; when a step the database is behind is not additive, it
 * reads the file as it is, read-only, so a read command from a copy newer
 * than the one that owns the database never raises its minimum reader past
 * that owner.
 *
 * **The instance.** The meta row also holds a random id minted when the row
 * is first written. A database deleted and created again, or another file put
 * in its place, has another id, so a process handed a database's id by its
 * parent can tell it is still talking to the same one.
 *
 * Opening returns an `Outcome`
 * ([ADR-0012](../../../docs/adr/ADR-0012-failures-as-values.md)); a throw out
 * of a migration's SQL is a defect in the plugin, not in the database.
 */
import { constants, Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { errnoCode, swallow } from "../errors.ts";
import { failed, ok, type Outcome } from "../outcome.ts";
import {
  baselineMigrations,
  needsHistory,
  recordMigration,
  verifyMigrations,
} from "./migrations.ts";
import { sourceDatabaseRefusal } from "./source.ts";
import { currentIso } from "../time.ts";

/** How long a write waits for another connection's transaction to end. */
const BUSY_MS = 10_000;

/**
 * Whether SQLite reported contention — `SQLITE_BUSY` or `SQLITE_LOCKED`, in
 * the base or an extended form (`SQLITE_BUSY_RECOVERY` while another
 * connection recovers the write-ahead log) — rather than a defect in the
 * database or its caller. A claim that opens with no wait of its own retries
 * these asynchronously, and the budget store throws them for a nonblocking
 * write's caller to catch the same way.
 */
export function sqliteContention(error: unknown): boolean {
  const code = errnoCode(error);
  return (
    code?.startsWith("SQLITE_BUSY") === true ||
    code?.startsWith("SQLITE_LOCKED") === true
  );
}

/** One step of a schema: the SQL that moves it one version forward. */
export interface Migration {
  readonly sql: string;
  /**
   * Whether a reader that knows only the previous version still uses the
   * database after this step: it adds tables, indexes or columns with
   * defaults, and changes or removes nothing such a reader reads.
   */
  readonly additive: boolean;
}

/**
 * An already-released ordering of a contiguous migration range whose completed
 * schema equals the canonical migration history. A database carrying that exact
 * completed sequence is verified structurally and accepted with its recorded
 * `db_migrations` rows preserved, so already-running processes of that release
 * stay compatible across upgrades.
 */
export interface EquivalentMigrationHistory {
  /** 1-based version of the first migration in the range. */
  readonly fromVersion: number;
  /** The migrations in the exact order that release recorded them. */
  readonly migrations: readonly Migration[];
}

/** A component's database: where it lives and its schema. */
export interface DatabaseSpec {
  readonly path: string;
  readonly migrations: readonly Migration[];
  /** Released migration-order variants whose completed range matches the canonical schema. */
  readonly equivalentHistories?: readonly EquivalentMigrationHistory[];
  /** Maximum time SQLite may wait for a lock while opening or migrating this database. */
  readonly busyMs?: number;
}

/** Why a database could not be opened. */
export type OpenCode =
  | "newer-schema"
  | "unopenable"
  | "migration-history"
  | "source-state";

/** The meta row: the instance id, and the version and minimum reader it was written for. */
const META = `
CREATE TABLE IF NOT EXISTS db_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  instance TEXT NOT NULL,
  version INTEGER NOT NULL,
  min_reader INTEGER NOT NULL,
  created_at TEXT NOT NULL
)`;

interface MetaRow {
  instance: string;
  version: number;
  min_reader: number;
}

/** The lowest version a reader must know to use a database at `version` of this schema. */
export function minimumReader(
  migrations: readonly Migration[],
  version: number,
): number {
  let floor = Math.min(1, version);
  for (let i = 1; i < Math.min(version, migrations.length); i++)
    if (!migrations[i]?.additive) floor = i + 1;
  return floor;
}

function userVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as {
    user_version: number;
  };
  return row.user_version;
}

function hasMeta(db: Database): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'db_meta'",
      )
      .get() !== null
  );
}

function metaRow(db: Database): MetaRow | null {
  if (!hasMeta(db)) return null;
  return db
    .query("SELECT instance, version, min_reader FROM db_meta WHERE id = 1")
    .get() as MetaRow | null;
}

/** The minimum reader a database at `version` records, by the rule in the header. */
function recordedMinimum(db: Database, version: number): number {
  const meta = metaRow(db);
  return meta !== null && meta.version === version ? meta.min_reader : version;
}

/** The refusal of a database this copy cannot read, or `null` when it can. */
function refusal(
  db: Database,
  spec: DatabaseSpec,
): Outcome<never, OpenCode> | null {
  const version = userVersion(db);
  const known = spec.migrations.length;
  if (version <= known) {
    const verified = verifyMigrations(db, spec, version);
    return verified.ok ? null : verified;
  }
  const minReader = recordedMinimum(db, version);
  if (minReader <= known) {
    const verified = verifyMigrations(db, spec, version);
    return verified.ok ? null : verified;
  }
  return failed(
    "newer-schema",
    `${spec.path} is at state schema version ${version}, which a newer plugin wrote and which needs a reader of version ${minReader} or later; this plugin knows version ${known}. Update the plugin, or move the file aside to start a new one`,
  );
}

interface DbStamp {
  dv: number;
  uv: number;
  sv: number;
}

interface VerifiedStamp {
  migrations: readonly Migration[];
  equivalentHistories: readonly EquivalentMigrationHistory[] | undefined;
  stamp: DbStamp;
}

function dbStamp(db: Database): DbStamp {
  return db
    .query(
      `SELECT (SELECT data_version FROM pragma_data_version) AS dv,
              (SELECT user_version FROM pragma_user_version) AS uv,
              (SELECT schema_version FROM pragma_schema_version) AS sv`,
    )
    .get() as DbStamp;
}

function verifiedMatches(
  verified: VerifiedStamp | undefined,
  spec: DatabaseSpec,
  stamp: DbStamp,
): boolean {
  return (
    verified !== undefined &&
    verified.migrations === spec.migrations &&
    verified.equivalentHistories === spec.equivalentHistories &&
    verified.stamp.dv === stamp.dv &&
    verified.stamp.uv === stamp.uv &&
    verified.stamp.sv === stamp.sv
  );
}

/**
 * Bring the schema to this copy's version, or leave a newer one as it is,
 * and keep the meta row current, in one write transaction: the version is
 * read again under the write lock, since another process may have migrated
 * it first.
 */
function migrate(db: Database, spec: DatabaseSpec): Outcome<DbStamp, OpenCode> {
  return db
    .transaction((): Outcome<DbStamp, OpenCode> => {
      const refused = refusal(db, spec);
      if (refused !== null) return refused;
      const known = spec.migrations.length;
      const version = userVersion(db);
      baselineMigrations(db, spec, version);
      for (let v = version; v < known; v++) {
        const migration = spec.migrations[v] as Migration;
        db.run(migration.sql);
        recordMigration(db, migration, v + 1);
      }
      const now = Math.max(version, known);
      if (now !== version) db.run(`PRAGMA user_version = ${now}`);
      db.run(META);
      const meta = metaRow(db);
      if (meta === null)
        db.run(
          "INSERT INTO db_meta (id, instance, version, min_reader, created_at) VALUES (1, ?, ?, ?, ?)",
          [
            randomUUID(),
            now,
            minimumReader(spec.migrations, now),
            currentIso(),
          ],
        );
      else if (meta.version !== now && now <= known)
        db.run("UPDATE db_meta SET version = ?, min_reader = ? WHERE id = 1", [
          now,
          minimumReader(spec.migrations, now),
        ]);
      return ok(dbStamp(db));
    })
    .immediate();
}

/** Whether the database needs a write before it is current: a migration, or its meta row. */
function needsWrite(db: Database, spec: DatabaseSpec): boolean {
  const version = userVersion(db);
  if (needsHistory(db, version)) return true;
  if (version < spec.migrations.length) return true;
  if (version > spec.migrations.length) return false;
  const meta = metaRow(db);
  return meta === null || meta.version !== version;
}

/** The compatibility decision and its write requirement read one SQLite snapshot. */
function inspectDatabase(
  db: Database,
  spec: DatabaseSpec,
): {
  readonly refusal: Outcome<never, OpenCode> | null;
  readonly write: boolean;
  readonly stamp: DbStamp;
} {
  return db.transaction(() => {
    const refused = refusal(db, spec);
    return {
      refusal: refused,
      write: refused === null && needsWrite(db, spec),
      stamp: dbStamp(db),
    };
  })();
}

interface Open {
  db: Database;
  dev: number;
  ino: number;
  /** Opened read-only by `openReader`, so nothing migrates it. */
  readOnly?: boolean;
  /** Schema/data stamp last verified clean for `spec`, skipping redundant re-hashing on cache hits. */
  verified?: VerifiedStamp | undefined;
}

const connections = new Map<string, Open>();

/** The file's identity, or `null` when it is gone. */
function fileId(path: string): { dev: number; ino: number } | null {
  try {
    const st = statSync(path);
    return { dev: st.dev, ino: st.ino };
  } catch (err) {
    swallow(err, "the database file could not be stat'ed");
    return null;
  }
}

/** The open entry this process already holds to `path`, while the file is still the one it opened. */
function cachedEntry(path: string): Open | null {
  const open = connections.get(path);
  if (open === undefined) return null;
  const now = fileId(path);
  if (now !== null && now.dev === open.dev && now.ino === open.ino) return open;
  open.db.close();
  connections.delete(path);
  return null;
}

/** The connection this process already holds to `path`, while the file is still the one it opened. */
function cached(path: string): Database | null {
  return cachedEntry(path)?.db ?? null;
}

function connect(
  spec: DatabaseSpec,
): Outcome<{ db: Database; stamp: DbStamp }, OpenCode> {
  const fresh = !existsSync(spec.path);
  let db: Database;
  try {
    mkdirSync(dirname(spec.path), { recursive: true, mode: 0o700 });
    db = new Database(spec.path, { create: true });
    if (fresh) chmodSync(spec.path, 0o600);
    db.run(`PRAGMA busy_timeout = ${spec.busyMs ?? BUSY_MS}`);
  } catch (error) {
    return failed(
      "unopenable",
      `${spec.path} cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  try {
    const inspected = inspectDatabase(db, spec);
    if (inspected.refusal !== null) {
      db.close();
      return inspected.refusal;
    }
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA foreign_keys = ON");
    let stamp = inspected.stamp;
    if (inspected.write) {
      const migrated = migrate(db, spec);
      if (!migrated.ok) {
        db.close();
        return migrated;
      }
      stamp = migrated.value;
    }
    return ok({ db, stamp });
  } catch (error) {
    db.close();
    return failed(
      "unopenable",
      `${spec.path} cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/** Re-check a held connection only when its data, schema or user version changed since last verification. */
function refreshConnection(
  open: Open,
  spec: DatabaseSpec,
): Outcome<Database, OpenCode> {
  try {
    // Callers that need best-effort access (such as outbound accounting) must
    // apply their timeout before inspecting or migrating a cached connection.
    open.db.run(`PRAGMA busy_timeout = ${spec.busyMs ?? BUSY_MS}`);
    if (verifiedMatches(open.verified, spec, dbStamp(open.db)))
      return ok(open.db);
    const inspected = inspectDatabase(open.db, spec);
    if (inspected.refusal !== null) {
      open.verified = undefined;
      return inspected.refusal;
    }
    let stamp = inspected.stamp;
    if (inspected.write) {
      const migrated = migrate(open.db, spec);
      if (!migrated.ok) {
        open.verified = undefined;
        return migrated;
      }
      stamp = migrated.value;
    }
    open.verified = {
      migrations: spec.migrations,
      equivalentHistories: spec.equivalentHistories,
      stamp,
    };
    return ok(open.db);
  } catch (error) {
    open.verified = undefined;
    return failed(
      "unopenable",
      `${spec.path} cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/**
 * The database at `spec.path`, opened once per process: created and migrated
 * to this copy's schema when it is new or older, used as it is when a newer
 * copy migrated it additively, refused (`newer-schema`, its reason naming
 * the database's version, the reader it needs and this copy's) when it needs
 * a newer reader. A connection is reopened when the file it was opened on has
 * been removed or replaced, or when `openReader` opened it read-only.
 */
export function openDatabase(spec: DatabaseSpec): Outcome<Database, OpenCode> {
  if (snapshots.has(spec.path)) return snapshotOpen(spec);
  const sourceRefusal = sourceDatabaseRefusal(spec.path);
  if (sourceRefusal !== null) return sourceRefusal;
  if (connections.get(spec.path)?.readOnly === true) closeDatabase(spec.path);
  const reused = cachedEntry(spec.path);
  if (reused !== null) return refreshConnection(reused, spec);
  const opened = connect(spec);
  if (!opened.ok) return opened;
  const id = fileId(spec.path);
  if (id !== null)
    connections.set(spec.path, {
      db: opened.value.db,
      ...id,
      verified: {
        migrations: spec.migrations,
        equivalentHistories: spec.equivalentHistories,
        stamp: opened.value.stamp,
      },
    });
  return ok(opened.value.db);
}

/** The columns a caller reads and writes, by table. */
export type KnownColumns = Readonly<Record<string, readonly string[]>>;

/** Which of `columns` the database lacks, as `table.column`. */
function missingColumns(db: Database, columns: KnownColumns): string[] {
  const missing: string[] = [];
  for (const [table, names] of Object.entries(columns)) {
    const present = new Set(
      (
        db.query("SELECT name FROM pragma_table_info(?)").all(table) as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    for (const name of names)
      if (!present.has(name)) missing.push(`${table}.${name}`);
  }
  return missing;
}

/** Why a newer-schema database cannot serve a caller of `columns`, or `null` when it can. */
function knownColumnsRefusal(
  conn: Database,
  spec: DatabaseSpec,
  columns: KnownColumns,
  reason: string,
): Outcome<never, OpenCode> | null {
  const verified = verifyMigrations(conn, spec, userVersion(conn));
  if (!verified.ok)
    return failed("newer-schema", `${reason}; ${verified.failure.reason}`);
  const missing = missingColumns(conn, columns);
  return missing.length === 0
    ? null
    : failed("newer-schema", `${reason}; it lacks ${missing.join(", ")}`);
}

/**
 * The database at `spec.path` for a caller that reads and writes only
 * `columns`: opened as `openDatabase` opens it, and, where that refuses a
 * schema whose minimum reader is newer than this copy, used as it is when its
 * migration history starts with this copy's and holds every one of `columns`
 * (see the header). Such a database is never migrated and its meta row never
 * written; the connection is this process's cached one, so a later
 * `openDatabase` checks it again and still refuses it.
 */
export function openKnownColumns(
  spec: DatabaseSpec,
  columns: KnownColumns,
): Outcome<Database, OpenCode> {
  const opened = openDatabase(spec);
  if (opened.ok || opened.failure.code !== "newer-schema") return opened;
  const held = cached(spec.path);
  let db: Database | undefined;
  try {
    db = held ?? openRaw(spec);
    const conn = db;
    const refused = conn.transaction(() =>
      knownColumnsRefusal(conn, spec, columns, opened.failure.reason),
    )();
    if (refused !== null) {
      if (held === null) db.close();
      return refused;
    }
    if (held === null) cacheConnection(spec.path, db, snapshots.has(spec.path));
    return ok(db);
  } catch (error) {
    if (held === null) db?.close();
    return failed(
      "unopenable",
      `${spec.path} cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/** A connection to the database file with this process's usual pragmas; read-only for one read in place. */
function openRaw(spec: DatabaseSpec): Database {
  const db = snapshots.has(spec.path)
    ? new Database(spec.path, { readonly: true })
    : new Database(spec.path);
  db.run(`PRAGMA busy_timeout = ${spec.busyMs ?? BUSY_MS}`);
  db.run("PRAGMA foreign_keys = ON");
  return db;
}

/** Keeps `db` as the process's connection to `path`, when the file has an identity. */
function cacheConnection(path: string, db: Database, readOnly = false): void {
  const id = fileId(path);
  if (id !== null) connections.set(path, { db, ...id, readOnly });
}

/** Whether moving a database at `version` to this copy's schema runs a step that is not additive, which a copy that knows only `version` could no longer read. */
function breaksOlderReaders(spec: DatabaseSpec, version: number): boolean {
  return spec.migrations.slice(version).some((step) => !step.additive);
}

/**
 * What `openReader` answers from a connection this process already holds, or
 * `null` when it must open the database afresh. A connection that stands at a
 * version a step that is not additive lies ahead of is kept as it is, so the
 * reader never migrates past the copy that owns the file; one the schema now
 * refuses is refused again, and a read-only one that could now be migrated
 * safely is dropped.
 */
function reusableReader(
  db: Database,
  spec: DatabaseSpec,
  readOnly: boolean,
): Outcome<Database, OpenCode> | null {
  const inspected = inspectDatabase(db, spec);
  if (inspected.refusal !== null) return readOnly ? inspected.refusal : null;
  if (!readOnly && !inspected.write) return null;
  if (!inspected.write || breaksOlderReaders(spec, userVersion(db)))
    return ok(db);
  return null;
}

/**
 * The cached connection for `spec.path` when it can serve a reader as it is;
 * `null` otherwise. A cached read-only connection that cannot, or one whose
 * inspection throws, is closed and forgotten so the caller opens afresh.
 */
function reuseCachedReader(
  spec: DatabaseSpec,
): Outcome<Database, OpenCode> | null {
  const held = cachedEntry(spec.path);
  if (held === null) return null;
  let kept: Outcome<Database, OpenCode> | null = null;
  let inspectable = true;
  try {
    if (
      held.readOnly !== true &&
      verifiedMatches(held.verified, spec, dbStamp(held.db))
    ) {
      held.db.run(`PRAGMA busy_timeout = ${spec.busyMs ?? BUSY_MS}`);
      return ok(held.db);
    }
    kept = reusableReader(held.db, spec, held.readOnly === true);
  } catch (error) {
    swallow(error, "the cached connection could not be inspected");
    inspectable = false;
  }
  if (kept !== null) return kept;
  if (!inspectable || held.readOnly === true) {
    held.db.close();
    connections.delete(spec.path);
  }
  return null;
}

/**
 * The database at `spec.path` for a process that only reads it, held as
 * `openDatabase` holds its connection. It is migrated as `openDatabase`
 * migrates it while every step it is behind is additive, since an older copy
 * still reads it then. When a step it is behind is not additive, it is
 * opened read-only and left at its version and minimum reader, so a reader
 * from a newer copy never moves the database past the copy that owns it; a
 * query that needs what the newer schema adds then fails as SQLite fails it.
 * A database that needs a newer reader is refused as `openDatabase` refuses
 * it. A missing file is created as `openDatabase` creates it.
 */
export function openReader(spec: DatabaseSpec): Outcome<Database, OpenCode> {
  if (snapshots.has(spec.path)) return snapshotOpen(spec);
  const sourceRefusal = sourceDatabaseRefusal(spec.path);
  if (sourceRefusal !== null) return sourceRefusal;
  const kept = reuseCachedReader(spec);
  if (kept !== null) return kept;
  if (!connections.has(spec.path)) {
    const probed = openReadOnly(spec);
    if (!probed.ok) return probed;
    const found = probed.value;
    if (found?.behind && breaksOlderReaders(spec, found.version)) {
      cacheConnection(spec.path, found.db, true);
      return ok(found.db);
    }
    found?.db.close();
  }
  return openDatabase(spec);
}

/**
 * A short-lived database connection that does not alter the process's cached
 * connection. Callers own the returned connection and must close it.
 *
 * This is for best-effort probes whose nonblocking timeout must not change a
 * stateful component's normal contention policy.
 */
export function openTransientDatabase(
  spec: DatabaseSpec,
): Outcome<Database, OpenCode> {
  const sourceRefusal = sourceDatabaseRefusal(spec.path);
  if (sourceRefusal !== null) return sourceRefusal;
  if (snapshots.has(spec.path)) return transientSnapshot(spec);
  const opened = connect(spec);
  return opened.ok ? ok(opened.value.db) : opened;
}

/** The caller's own read-only connection to a file read in place. */
function transientSnapshot(spec: DatabaseSpec): Outcome<Database, OpenCode> {
  const opened = openReadOnly(spec);
  if (!opened.ok) return opened;
  return opened.value === null ? missingSnapshot(spec) : ok(opened.value.db);
}

/** A database opened for reading only, and whether its owner's next open would write to it. */
export interface ReadOnlyDatabase {
  readonly db: Database;
  /** The schema version the file is at. */
  readonly version: number;
  /** Whether opening it through `openDatabase` would migrate it or write its meta row. */
  readonly behind: boolean;
}

/**
 * The database at `spec.path` opened read-only, for a reader that must not
 * choose when its owner's database migrates: nothing is created, migrated or
 * written, and the connection is the caller's to close. `null` when there is
 * no file. A database a newer plugin wrote that needs a newer reader is
 * refused (`newer-schema`) as `openDatabase` refuses it; an older one is
 * returned as it is, `behind` set, for the caller to read what its schema
 * holds.
 * `immutable` leaves even SQLite's WAL sidecars alone. The caller must
 * verify that there is no active journal and the file stays unchanged for
 * the whole read.
 */
export function openReadOnly(
  spec: DatabaseSpec,
  mode: "live" | "immutable" = "live",
): Outcome<ReadOnlyDatabase | null, OpenCode> {
  const sourceRefusal = sourceDatabaseRefusal(spec.path);
  if (sourceRefusal !== null) return sourceRefusal;
  if (!existsSync(spec.path)) return ok(null);
  let db: Database | undefined;
  try {
    db =
      mode === "immutable"
        ? new Database(
            `${pathToFileURL(spec.path).href}?immutable=1`,
            constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
          )
        : new Database(spec.path, { readonly: true });
    db.run(`PRAGMA busy_timeout = ${BUSY_MS}`);
    const inspected = inspectDatabase(db, spec);
    if (inspected.refusal !== null) {
      db.close();
      return inspected.refusal;
    }
    return ok({
      db,
      version: userVersion(db),
      behind: inspected.write,
    });
  } catch (error) {
    db?.close();
    return failed(
      "unopenable",
      `${spec.path} cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/**
 * The database at `spec.path` read in place, as a snapshot another process
 * writes and replaces whole: opened as `openReadOnly` opens it, so nothing is
 * created, migrated or written, and held as this process's connection while
 * the file is the one it opened. A file replaced under the same name (written
 * aside, then renamed over it) is opened afresh on the next call, so the
 * reader follows the newest snapshot without copying it. `null` when there is
 * no file, and `unopenable` when this process holds the file open for
 * writing, which is a caller that writes it rather than a reader of a snapshot.
 * A snapshot in rollback-journal mode, which `VACUUM INTO` writes,
 * reads from read-only storage; one in WAL mode needs a directory SQLite can
 * write its shared-memory file to.
 */
export function openSnapshot(
  spec: DatabaseSpec,
): Outcome<Database | null, OpenCode> {
  const held = connections.get(spec.path);
  const reused = held === undefined ? null : cached(spec.path);
  if (reused !== null && held?.readOnly === true) return ok(reused);
  // A connection open for writing belongs to a caller that writes the file:
  // closing it hands that caller a closed database on its next query, so a
  // file read in place beside a writer is refused rather than taken over.
  if (reused !== null)
    return failed(
      "unopenable",
      `${spec.path} is open for writing in this process; a snapshot is read in place, never beside a writer`,
    );
  const opened = openReadOnly(spec);
  if (!opened.ok) return opened;
  if (opened.value === null) return ok(null);
  cacheConnection(spec.path, opened.value.db, true);
  return ok(opened.value.db);
}

/** The database files this process reads in place as snapshots (`readInPlace`), with how many callers hold each. */
const snapshots = new Map<string, number>();

/**
 * From here on, open the database at `path` read-only and in place,
 * whichever open a caller asks for (`openDatabase`, `openReader`,
 * `openKnownColumns`, `openTransientDatabase`): never created, migrated or
 * written. A process serving a snapshot another process writes calls it for
 * that file, so every reader beneath it reads the snapshot as it lies, and
 * calls what it returns when it stops serving. The file is read in place
 * until every caller has done so.
 */
export function readInPlace(path: string): () => void {
  snapshots.set(path, (snapshots.get(path) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const others = (snapshots.get(path) ?? 1) - 1;
    if (others > 0) {
      snapshots.set(path, others);
      return;
    }
    snapshots.delete(path);
    closeDatabase(path);
  };
}

/** `openSnapshot` for an open that must answer with a database: a missing file is `unopenable`. */
function snapshotOpen(spec: DatabaseSpec): Outcome<Database, OpenCode> {
  const opened = openSnapshot(spec);
  if (!opened.ok) return opened;
  return opened.value === null ? missingSnapshot(spec) : ok(opened.value);
}

/** The refusal of a file read in place that is not there. */
function missingSnapshot(spec: DatabaseSpec): Outcome<never, OpenCode> {
  return failed(
    "unopenable",
    `${spec.path} does not exist; a snapshot is read where it lies and never created`,
  );
}

/** Close and forget this process's connection to `path`, when it holds one. */
export function closeDatabase(path: string): void {
  connections.get(path)?.db.close();
  connections.delete(path);
}

// Allow a test harness preload to close this realm's cached SQLite connection
// to its scoped default budget database at teardown without importing this
// module at startup. Only a realm an active harness marks registers a closer,
// so a production copy keeps no realm-lifetime reference, and the harness
// retires its registrations when its scope is done.
const closeDatabaseKey = Symbol.for("jig.records.close-database");
const closeDatabaseHarnessKey = Symbol.for(
  "jig.records.close-database.harness",
);
const closeDatabaseGlobals = globalThis as typeof globalThis & {
  [closeDatabaseKey]?: Set<(path: string) => void>;
  [closeDatabaseHarnessKey]?: boolean;
};
if (closeDatabaseGlobals[closeDatabaseHarnessKey] === true) {
  const closeDatabaseClosers =
    closeDatabaseGlobals[closeDatabaseKey] ?? new Set();
  closeDatabaseClosers.add(closeDatabase);
  closeDatabaseGlobals[closeDatabaseKey] = closeDatabaseClosers;
}

/** The schema version of the database at `path`, read without migrating it; `null` when it cannot be read. */
export function schemaVersion(path: string): number | null {
  if (sourceDatabaseRefusal(path) !== null) return null;
  try {
    const db = new Database(path, { readonly: true });
    try {
      return userVersion(db);
    } finally {
      db.close();
    }
  } catch (err) {
    swallow(err, "the database's schema version could not be read");
    return null;
  }
}

/** The database's instance id: random, minted with its meta row. */
export function databaseInstance(db: Database): string {
  return metaRow(db)?.instance ?? "";
}

/**
 * Run `fn` in one write transaction: everything it writes lands, or none of it
 * does. `busyMs` waits that long for another writer for this transaction only.
 */
export function inTransaction<T>(
  db: Database,
  fn: () => T,
  busyMs?: number,
): T {
  if (busyMs === undefined) return db.transaction(fn).immediate();
  const { timeout } = db.query("PRAGMA busy_timeout").get() as {
    timeout: number;
  };
  db.run(`PRAGMA busy_timeout = ${busyMs}`);
  try {
    return db.transaction(fn).immediate();
  } finally {
    db.run(`PRAGMA busy_timeout = ${timeout}`);
  }
}
