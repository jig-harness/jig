/**
 * The dashboard's snapshot of the state database, for a page that cannot
 * reach the host's own database (an isolated service): one file holding the
 * whole schema, at the source's version and migration history, and the rows
 * of only the tables the page reads (`DASHBOARD_TABLES`). The other tables are
 * there, empty, so the snapshot opens as any state database does. It is
 * written in one read of the source, in rollback-journal mode so a reader on
 * read-only storage reads it in place (`serveDashboard`'s `snapshot`), aside
 * under `<target>.new`, and renamed over `target` once whole.
 *
 * The page reads it where it lies and keeps no copy, so its memory follows
 * what it shows, not the size of the host's database; the snapshot itself
 * holds what the page reads and nothing else.
 */
import { Database } from "bun:sqlite";
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { OpenCode } from "../../shared/records/db.ts";
import { readOnlyStateDb, statePath } from "./state.ts";

/**
 * The tables whose rows the page reads: the database's own version and
 * migration history, the newest tick's line, the local loop's view, the
 * outcome log, and the launches its drive history is read from.
 */
export const DASHBOARD_TABLES: readonly string[] = [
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

/** The source's schema version, or why the snapshot is refused: no database, or one this plugin cannot read. */
function sourceVersion(root: string): Outcome<number, SnapshotCode> {
  const opened = readOnlyStateDb(root);
  if (!opened.ok) return opened;
  if (opened.value === null)
    return failed("no-database", `${statePath(root)} does not exist yet`);
  opened.value.db.close();
  return ok(opened.value.version);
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

/**
 * Write the dashboard's snapshot of the state database under `root` to
 * `target`. A source a newer plugin wrote is refused, as every reader of it
 * refuses it; a missing one is `no-database`, and nothing is written.
 */
export function writeDashboardSnapshot(
  root: string,
  target: string,
): Outcome<SnapshotWritten, SnapshotCode> {
  const version = sourceVersion(root);
  const source = statePath(root);
  if (!version.ok) return version;
  const staged = `${target}.new`;
  return attempt(
    "snapshot-failed",
    `the snapshot of ${source} could not be written to ${target}`,
    () => {
      rmSync(staged, { force: true });
      const out = new Database(staged, { create: true });
      let copied: { rows: Record<string, number>; version: number } | null =
        null;
      try {
        out.run("PRAGMA journal_mode = DELETE");
        out.run("PRAGMA busy_timeout = 5000");
        out.run("ATTACH DATABASE ? AS src", [source]);
        copied = out.transaction(() => {
          const rows = copyInto(out);
          const { user_version } = out
            .query("PRAGMA src.user_version")
            .get() as { user_version: number };
          out.run(`PRAGMA main.user_version = ${Number(user_version)}`);
          return { rows, version: Number(user_version) };
        })();
        out.run("DETACH DATABASE src");
      } finally {
        out.close();
        if (copied === null) rmSync(staged, { force: true });
      }
      renameSync(staged, target);
      return {
        target,
        version: copied?.version ?? version.value,
        rows: copied?.rows ?? {},
        bytes: existsSync(target) ? statSync(target).size : 0,
      };
    },
  );
}
