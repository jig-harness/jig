/** Migration identities and the structural baseline for databases predating them. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { failed, ok, type Outcome } from "../outcome.ts";
import type {
  DatabaseSpec,
  EquivalentMigrationHistory,
  Migration,
} from "./db.ts";

const TABLE = `CREATE TABLE IF NOT EXISTS db_migrations (
  version INTEGER PRIMARY KEY,
  digest TEXT NOT NULL,
  evidence TEXT NOT NULL CHECK (evidence IN ('schema', 'applied'))
)`;

const digests = new WeakMap<Migration, string>();

function digest(migration: Migration): string {
  let hash = digests.get(migration);
  if (hash === undefined) {
    hash = createHash("sha256")
      .update(JSON.stringify([migration.sql, migration.additive]))
      .digest("hex");
    digests.set(migration, hash);
  }
  return hash;
}

function hasHistory(db: Database): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'db_migrations'",
      )
      .get() !== null
  );
}

interface Step {
  version: number;
  digest: string;
}
function steps(db: Database): Step[] | null {
  return hasHistory(db)
    ? (db
        .query("SELECT version, digest FROM db_migrations ORDER BY version")
        .all() as Step[])
    : null;
}

/** Completeness is decided from the same snapshot whose digests were checked. */
function incomplete(
  recorded: readonly Step[] | null,
  version: number,
): boolean {
  return (
    recorded === null ||
    recorded.length !== version ||
    recorded.some((step, i) => step.version !== i + 1)
  );
}

export function needsHistory(db: Database, version: number): boolean {
  return incomplete(steps(db), version);
}

/** SQLite's own normalized DDL includes columns, constraints, indexes, views and triggers. */
function schema(db: Database): string {
  return JSON.stringify(
    db
      .query(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE name NOT GLOB 'sqlite_*' AND name NOT IN ('db_meta', 'db_migrations')
    ORDER BY type, name`)
      .all(),
  );
}

const expectedSchemas = new WeakMap<
  readonly Migration[],
  Map<number, string>
>();

function expectedSchemaAt(
  migrations: readonly Migration[],
  version: number,
): string {
  let byVersion = expectedSchemas.get(migrations);
  if (byVersion === undefined) {
    byVersion = new Map();
    expectedSchemas.set(migrations, byVersion);
  }
  const cached = byVersion.get(version);
  if (cached !== undefined) return cached;
  const expected = new Database(":memory:");
  try {
    for (const migration of migrations.slice(0, version))
      expected.run(migration.sql);
    const ddl = schema(expected);
    byVersion.set(version, ddl);
    return ddl;
  } finally {
    expected.close();
  }
}

/** Whether `db`'s current structure matches a fresh replay of `spec.migrations[0..version)`. */
function schemaMatches(
  db: Database,
  spec: DatabaseSpec,
  version: number,
): boolean {
  return schema(db) === expectedSchemaAt(spec.migrations, version);
}

/** Every non-internal schema object (`type:name`) and every table's column set. */
function schemaObjects(db: Database): {
  entries: Set<string>;
  columns: Map<string, Set<string>>;
} {
  const rows = db
    .query(`SELECT type, name FROM sqlite_master
    WHERE name NOT GLOB 'sqlite_*' AND name NOT IN ('db_meta', 'db_migrations')`)
    .all() as Array<{ type: string; name: string }>;
  const entries = new Set<string>();
  const columns = new Map<string, Set<string>>();
  for (const row of rows) {
    entries.add(`${row.type}:${row.name}`);
    if (row.type !== "table") continue;
    const cols = db
      .query("SELECT name FROM pragma_table_info(?)")
      .all(row.name) as Array<{ name: string }>;
    columns.set(row.name, new Set(cols.map((c) => c.name)));
  }
  return { entries, columns };
}

interface RangeDelta {
  addedEntries: string[];
  addedColumns: Array<[string, string]>;
}

const rangeDeltas = new WeakMap<
  readonly Migration[],
  Map<string, RangeDelta>
>();

function expectedRangeDelta(
  migrations: readonly Migration[],
  fromVersion: number,
  end: number,
): RangeDelta {
  let byRange = rangeDeltas.get(migrations);
  if (byRange === undefined) {
    byRange = new Map();
    rangeDeltas.set(migrations, byRange);
  }
  const key = `${fromVersion}:${end}`;
  const cached = byRange.get(key);
  if (cached !== undefined) return cached;
  const expected = new Database(":memory:");
  try {
    for (const migration of migrations.slice(0, fromVersion - 1))
      expected.run(migration.sql);
    const before = schemaObjects(expected);
    for (const migration of migrations.slice(fromVersion - 1, end))
      expected.run(migration.sql);
    const after = schemaObjects(expected);
    const addedEntries: string[] = [];
    for (const entry of after.entries)
      if (!before.entries.has(entry)) addedEntries.push(entry);
    const addedColumns: Array<[string, string]> = [];
    for (const [table, cols] of after.columns) {
      const prior = before.columns.get(table);
      for (const col of cols)
        if (!prior?.has(col)) addedColumns.push([table, col]);
    }
    const delta = { addedEntries, addedColumns };
    byRange.set(key, delta);
    return delta;
  } finally {
    expected.close();
  }
}

/** Whether every table, index and column added by canonical `fromVersion..end` exists in `db`. */
function rangeSchemaPresent(
  db: Database,
  spec: DatabaseSpec,
  fromVersion: number,
  end: number,
): boolean {
  const delta = expectedRangeDelta(spec.migrations, fromVersion, end);
  const live = schemaObjects(db);
  for (const entry of delta.addedEntries)
    if (!live.entries.has(entry)) return false;
  for (const [table, col] of delta.addedColumns)
    if (!live.columns.get(table)?.has(col)) return false;
  return true;
}

/** Expected migration for 1-based `stepVersion` under `candidate`, or canonical outside its range. */
function expectedMigrationFor(
  spec: DatabaseSpec,
  candidate: EquivalentMigrationHistory,
  stepVersion: number,
): Migration | undefined {
  const offset = stepVersion - candidate.fromVersion;
  return offset >= 0 && offset < candidate.migrations.length
    ? candidate.migrations[offset]
    : spec.migrations[stepVersion - 1];
}

/** Whether `recorded` matches `candidate` for its range and canonical steps elsewhere, differing at least once. */
function matchesEquivalentCandidate(
  recorded: readonly Step[],
  spec: DatabaseSpec,
  version: number,
  candidate: EquivalentMigrationHistory,
): boolean {
  const end = candidate.fromVersion + candidate.migrations.length - 1;
  if (
    candidate.migrations.length === 0 ||
    candidate.fromVersion < 1 ||
    end > version ||
    end > spec.migrations.length
  )
    return false;
  let differsFromCanonical = false;
  for (const step of recorded) {
    if (step.version < 1 || step.version > version) return false;
    if (step.version > spec.migrations.length) continue;
    const expected = expectedMigrationFor(spec, candidate, step.version);
    if (expected === undefined || digest(expected) !== step.digest)
      return false;
    const canonical = spec.migrations[step.version - 1];
    if (canonical !== undefined && digest(canonical) !== step.digest)
      differsFromCanonical = true;
  }
  return differsFromCanonical;
}

/**
 * The declared equivalent migration history whose exact digests match
 * `recorded` for a complete database at `version`, or `null` when none does.
 * Only a completed range (`end <= version` and `end <= spec.migrations.length`)
 * with at least one step differing from canonical order qualifies; partial or
 * incomplete histories never match.
 */
function matchingEquivalentHistory(
  recorded: readonly Step[] | null,
  spec: DatabaseSpec,
  version: number,
): EquivalentMigrationHistory | null {
  if (recorded === null || incomplete(recorded, version)) return null;
  return (
    (spec.equivalentHistories ?? []).find((candidate) =>
      matchesEquivalentCandidate(recorded, spec, version, candidate),
    ) ?? null
  );
}

/** Whether `db` structurally satisfies `equivalent` at `version`. */
function equivalentSchemaValid(
  db: Database,
  spec: DatabaseSpec,
  version: number,
  equivalent: EquivalentMigrationHistory,
): boolean {
  if (version <= spec.migrations.length)
    return schemaMatches(db, spec, version);
  const end = equivalent.fromVersion + equivalent.migrations.length - 1;
  return rangeSchemaPresent(db, spec, equivalent.fromVersion, end);
}

/** Check every known recorded identity; missing history requires a structural comparison. */
export function verifyMigrations(
  db: Database,
  spec: DatabaseSpec,
  version: number,
): Outcome<null, "migration-history"> {
  const recorded = steps(db);
  const mismatch = (recorded ?? []).find((step) => {
    const expected = spec.migrations[step.version - 1];
    return (
      step.version < 1 ||
      step.version > version ||
      (expected !== undefined && digest(expected) !== step.digest)
    );
  });
  if (mismatch !== undefined) {
    const equivalent = matchingEquivalentHistory(recorded, spec, version);
    if (
      equivalent !== null &&
      equivalentSchemaValid(db, spec, version, equivalent)
    )
      return ok(null);
    return failed(
      "migration-history",
      `${spec.path}: migration ${mismatch.version} differs from this plugin's migration history; leave the database unchanged and ask its operator to reconcile the histories`,
    );
  }
  if (!incomplete(recorded, version)) return ok(null);
  if (version > spec.migrations.length)
    return failed(
      "migration-history",
      `${spec.path}: migration history is incomplete at version ${version}; open it with the newer plugin that knows its full schema before using this copy`,
    );
  if (!schemaMatches(db, spec, version))
    return failed(
      "migration-history",
      `${spec.path}: legacy schema at version ${version} differs from this plugin's migrations; leave the database unchanged and ask its operator to reconcile the schemas`,
    );
  return ok(null);
}

/** Called under the migration write lock, after verification and before running new SQL. */
export function baselineMigrations(
  db: Database,
  spec: DatabaseSpec,
  version: number,
): void {
  db.run(TABLE);
  for (let i = 0; i < Math.min(version, spec.migrations.length); i++)
    db.run("INSERT OR IGNORE INTO db_migrations VALUES (?, ?, 'schema')", [
      i + 1,
      digest(spec.migrations[i] as Migration),
    ]);
}

/** The SQL and its identity are committed in the same transaction. */
export function recordMigration(
  db: Database,
  migration: Migration,
  version: number,
): void {
  db.run("INSERT INTO db_migrations VALUES (?, ?, 'applied')", [
    version,
    digest(migration),
  ]);
}
