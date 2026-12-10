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
 * The copy holds the host's records, so the staged file is created
 * owner-only (`0600`) before a row lands in it, whatever the process umask
 * says — and every later write keeps the mode of the file it replaces, so a
 * deployment that granted its dashboard's user access to the snapshot does
 * not lose that grant with the next one. The copy is renamed over the
 * target, so a target or staging path that is the source itself, or one of
 * the files SQLite keeps beside it while the dispatcher uses it, is refused
 * before anything is removed or written: neither the live database nor a file
 * its connection is writing is ever replaced by the trimmed copy.
 *
 * The page reads it where it lies and keeps no copy, so its memory follows
 * what it shows, not the size of the host's database; the snapshot itself
 * holds what the page reads and nothing else.
 */
import { constants, Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  lstatSync,
  renameSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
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

/** A file's identity: the device and inode that name it, whatever path reaches it. */
interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

/** The file `path` names, or `null` when nothing is there or it cannot be read. */
function identity(path: string): FileIdentity | null {
  const stat = attempt("snapshot-failed", `${path} could not be read`, () =>
    statSync(path, { throwIfNoEntry: false }),
  );
  if (!stat.ok || stat.value === undefined) return null;
  return { dev: stat.value.dev, ino: stat.value.ino };
}

/** `path` with its directory's links and `..` segments resolved, so two spellings of one file compare equal; the path as given when its directory does not resolve. */
function resolved(path: string): string {
  const real = attempt("snapshot-failed", `${path} could not be resolved`, () =>
    realpathSync.native(dirname(path)),
  );
  return real.ok ? join(real.value, basename(path)) : path;
}

/**
 * The suffixes of the files SQLite keeps beside the database at `source`
 * while the dispatcher uses it: its write-ahead log and the shared-memory
 * index beside it, and the rollback journal of a connection that is not in
 * WAL mode. A write log holds committed changes no checkpoint has moved into
 * the database yet, so replacing one with the trimmed copy loses them or
 * corrupts the database beside it.
 */
const SIDECARS = ["-wal", "-shm", "-journal"] as const;

/** Whether `path` names the file at `file`: the same file through a link or a hard link, or the same path with its directory's symbols resolved. */
function namesFile(file: string, path: string): boolean {
  const fileId = identity(file);
  const pathId = identity(path);
  if (fileId !== null && pathId !== null)
    return fileId.dev === pathId.dev && fileId.ino === pathId.ino;
  return resolved(file) === resolved(path);
}

/** Whether `path` names the database at `source` or one of the files SQLite keeps beside it. */
function namesSource(source: string, path: string): boolean {
  return [source, ...SIDECARS.map((suffix) => `${source}${suffix}`)].some(
    (file) => namesFile(file, path),
  );
}

/** Why the snapshot is refused before anything is written: no source database, one this plugin cannot read, a path that is the source or a file beside it, or no directory to write into. */
function refused(
  root: string,
  target: string,
  staged: string,
): Outcome<never, SnapshotCode> | null {
  const opened = readOnlyStateDb(root);
  if (!opened.ok) return opened;
  if (opened.value === null)
    return failed("no-database", `${statePath(root)} does not exist yet`);
  opened.value.db.close();
  const source = statePath(root);
  // The copy is renamed over the target, so a target or staging path that is
  // the source itself, or a file SQLite keeps beside it, would replace what
  // the dispatcher's connection lives on with the trimmed copy. Refuse it,
  // through a symbolic or hard link or a `..` segment included, before
  // anything is removed or written.
  for (const path of [target, staged])
    if (namesSource(source, path))
      return failed(
        "snapshot-failed",
        `the snapshot's ${path === target ? "target" : "staging path"} ${path} is the dispatcher's own database ${source} or a file SQLite keeps beside it; write the snapshot somewhere else`,
      );
  return existsSync(dirname(target))
    ? null
    : failed(
        "snapshot-failed",
        `the snapshot's directory ${dirname(target)} does not exist; create it, readable by the dashboard's user`,
      );
}

/** The mode the snapshot at `target` takes: the one a deployment gave the file it replaces, so access it granted is not undone by the next write; owner-only otherwise. */
function snapshotMode(target: string): number {
  const existing = attempt(
    "snapshot-failed",
    `${target} could not be read`,
    () => lstatSync(target, { throwIfNoEntry: false }),
  );
  return existing.ok && existing.value?.isFile()
    ? existing.value.mode & 0o777
    : 0o600;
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
 * Create the staged copy owner-only: `wx` applies the mode as the file is
 * made, and the chmod undoes the umask, so no row is ever copied into a file
 * another user can read.
 */
function createStaged(staged: string): void {
  writeFileSync(staged, "", { mode: 0o600, flag: "wx" });
  chmodSync(staged, 0o600);
}

/** Copy the source, opened read-only, into a new database at `staged`; its schema version. */
function copyStaged(
  source: string,
  staged: string,
): { rows: Record<string, number>; version: number } {
  createStaged(staged);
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
  const staged = `${target}.new`;
  const refusal = refused(root, target, staged);
  if (refusal !== null) return refusal;
  const source = statePath(root);
  const written = attempt(
    "snapshot-failed",
    `the snapshot of ${source} could not be written to ${target}`,
    (): Outcome<SnapshotWritten, OpenCode> => {
      discard(staged);
      const { rows } = copyStaged(source, staged);
      const version = bringUp(staged);
      if (!version.ok) return version;
      // Wide only once the copy is whole: the deployment set this mode on the
      // file the snapshot replaces to let its dashboard's user read it.
      chmodSync(staged, snapshotMode(target));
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
