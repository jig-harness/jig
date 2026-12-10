/**
 * The dashboard's snapshot of the state database, for a page that cannot
 * reach the host's own database (an isolated service): one file holding the
 * whole schema, with the rows of only the tables the page reads and of the two
 * an opener checks (`DASHBOARD_TABLES`). The other tables are there, empty, so
 * the snapshot opens as any state database does. Its meta row comes across
 * whole, the source's instance id included: the copy is the source database
 * as of its copy, so a reader sees the database it mirrors rather than one
 * minted afresh at every write. It is copied in one read of
 * the source, which is opened read-only, then brought up to this plugin's
 * schema where the source is behind it, since a reader in place migrates
 * nothing. It is written aside under `<target>.new`, left in rollback-journal
 * mode so a reader on read-only storage reads it in place
 * (`serveDashboard`'s `snapshot`), and renamed over `target` once whole.
 *
 * The page reads it where it lies and keeps no copy, so its memory follows
 * what it shows, not the size of the host's database; the snapshot itself
 * holds what the page reads and nothing else.
 */
import { constants, Database } from "bun:sqlite";
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  closeDatabase,
  openDatabase,
  type OpenCode,
} from "../../shared/records/db.ts";
import {
  EQUIVALENT_HISTORIES,
  MIGRATIONS,
  readOnlyStateDb,
  statePath,
} from "./state.ts";

/**
 * The tables whose rows the snapshot carries: the database's own meta row and
 * migration history, which an opener checks, and what the page reads, the
 * newest tick's line, the local loop's view, the outcome log, and the
 * launches its recurring classes read drive history from.
 */
const DASHBOARD_TABLES: readonly string[] = [
  "db_meta",
  "db_migrations",
  "tick_line",
  "local_view",
  "log",
  "launches",
];

/** What one snapshot holds. */
export interface SnapshotWritten {
  readonly target: string;
  readonly version: number;
  /** Rows copied, by table; every other table is empty. */
  readonly rows: Readonly<Record<string, number>>;
  readonly bytes: number;
}

type SnapshotCode = OpenCode | "no-database" | "snapshot-failed";
interface SchemaObject {
  type: string;
  name: string;
  sql: string;
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Why the snapshot is refused before anything is written: no source database, one this plugin cannot read, or no directory to write into. */
function refused(
  root: string,
  target: string,
): Outcome<never, SnapshotCode> | null {
  const opened = readOnlyStateDb(root);
  if (!opened.ok) return opened;
  if (opened.value === null)
    return failed("no-database", `${statePath(root)} does not exist yet`);
  opened.value.db.close();
  return existsSync(dirname(target))
    ? null
    : failed(
        "snapshot-failed",
        `the snapshot's directory ${dirname(target)} does not exist; create it, readable by the dashboard's user`,
      );
}

/** Copy the schema and the page's rows from `src` into `out`'s main database, in one transaction. */
function copyInto(out: Database): Record<string, number> {
  const objects = out
    .query(
      `SELECT type, name, sql FROM src.sqlite_master
       WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
       ORDER BY rowid`,
    )
    .all() as SchemaObject[];
  const rows: Record<string, number> = {};
  const of = (type: string) => objects.filter((o) => o.type === type);
  // Tables, their rows, then indexes, views and triggers: a trigger created
  // before the rows would fire on each copied one.
  for (const table of of("table")) out.run(table.sql);
  for (const table of of("table")) {
    if (!DASHBOARD_TABLES.includes(table.name)) continue;
    const name = quoted(table.name);
    rows[table.name] = out.run(
      `INSERT INTO main.${name} SELECT * FROM src.${name}`,
    ).changes;
  }
  for (const type of ["index", "view", "trigger"])
    for (const object of of(type)) out.run(object.sql);
  return rows;
}

/** Copy the source, opened read-only, into a new database at `staged`; its schema version. */
function copyStaged(
  source: string,
  staged: string,
): { rows: Record<string, number>; version: number } {
  const out = new Database(
    staged,
    constants.SQLITE_OPEN_READWRITE |
      constants.SQLITE_OPEN_CREATE |
      constants.SQLITE_OPEN_URI,
  );
  try {
    out.run("PRAGMA journal_mode = DELETE");
    out.run("PRAGMA busy_timeout = 5000");
    // Read-only, so a source that has gone is an error and never created.
    out.run("ATTACH DATABASE ? AS src", [
      `${pathToFileURL(source).href}?mode=ro`,
    ]);
    const copied = out.transaction(() => {
      const rows = copyInto(out);
      const { user_version } = out.query("PRAGMA src.user_version").get() as {
        user_version: number;
      };
      out.run(`PRAGMA main.user_version = ${Number(user_version)}`);
      return { rows, version: Number(user_version) };
    })();
    out.run("DETACH DATABASE src");
    return copied;
  } finally {
    out.close();
  }
}

/** Bring the private copy at `staged` up to this plugin's schema, back in rollback-journal mode; its version. */
function bringUp(staged: string): Outcome<number, OpenCode> {
  const opened = openDatabase({
    path: staged,
    migrations: MIGRATIONS,
    equivalentHistories: EQUIVALENT_HISTORIES,
  });
  if (!opened.ok) return opened;
  try {
    opened.value.run("PRAGMA journal_mode = DELETE");
    const { user_version } = opened.value
      .query("PRAGMA user_version")
      .get() as { user_version: number };
    return ok(user_version);
  } finally {
    closeDatabase(staged);
  }
}

/** Remove a staged copy and the journal a write that crashed left beside it. */
function discard(staged: string): void {
  for (const path of [staged, `${staged}-journal`])
    rmSync(path, { force: true });
}

/**
 * Write the dashboard's snapshot of the state database under `root` to
 * `target`. A source a newer plugin wrote is refused, as every reader of it
 * refuses it; a missing one is `no-database`, and nothing is written.
 */
export function writeDashboardSnapshot(
  root: string,
  target: string,
): Outcome<SnapshotWritten, SnapshotCode> {
  const refusal = refused(root, target);
  if (refusal !== null) return refusal;
  const source = statePath(root);
  const staged = `${target}.new`;
  const written = attempt(
    "snapshot-failed",
    `the snapshot of ${source} could not be written to ${target}`,
    (): Outcome<SnapshotWritten, OpenCode> => {
      discard(staged);
      const { rows } = copyStaged(source, staged);
      const version = bringUp(staged);
      if (!version.ok) return version;
      renameSync(staged, target);
      return ok({
        target,
        version: version.value,
        rows,
        bytes: statSync(target).size,
      });
    },
  );
  if (!written.ok || !written.value.ok) discard(staged);
  return written.ok ? written.value : written;
}
