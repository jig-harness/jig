import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import { openAlone, unreadable } from "../storage/alone.ts";
import anchorSchema from "./anchor.sql" with { type: "text" };
import {
  type CoordinatorRow,
  decodeFence,
  failure,
  matchesFence,
  success,
  validFence,
} from "./integrity.ts";
import payloadSchema from "./payload.sql" with { type: "text" };
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryFence,
  type RecoveryResult,
} from "./port.ts";
import fileSchema from "./sqlite.sql" with { type: "text" };
import {
  faultOf,
  identity,
  locate,
  matchesNote,
  noteChanged,
  noteChanging,
  noteFile,
  RecoveryLogFault,
  stamp,
  syncDirectory,
} from "./sqlite-place.ts";

const LOG_APPLICATION_ID = 0x4a4c4f47; // JLOG
const LOG_FORMAT_VERSION = 1;
// About as large as SQLite lets its log grow before a checkpoint of its own.
const walLimitBytes = 4 * 1024 * 1024;

const walFile = (path: string) => `${path}-wal`;
const walSize = (path: string) =>
  statSync(walFile(path), { throwIfNoEntry: false })?.size ?? 0;

/** The part of the write-ahead log's header that SQLite changes each time it
 * starts that file again. SQLite holds no lock on this file that closing it
 * here could release. */
function walSalts(path: string): string {
  const salts = Buffer.alloc(8);
  const file = openSync(walFile(path), "r");
  try {
    readSync(file, salts, 0, salts.length, 16);
  } finally {
    closeSync(file);
  }
  return salts.toString("hex");
}

/** Create the log of a new instance. Nothing else ever creates one, so a lost
 * log is never mistaken for an empty one. It appears at its path complete, and
 * of several processes that create it one wins. The others change nothing. */
export function createSqliteRecoveryLog(
  given: string,
  instanceId: string,
  partitions: readonly string[] = ["directory", "work"],
) {
  let draft: string | undefined;
  try {
    const path = join(realpathSync(dirname(given)), basename(given));
    if (existsSync(path)) throw new RecoveryLogFault("log-exists", path);
    // What a lost log left. SQLite would read its entries into the new one.
    for (const left of [walFile(path), noteFile(path)])
      if (existsSync(left)) throw new RecoveryLogFault("log-leftovers", left);
    draft = `${path}-draft-${randomUUID()}`;
    closeSync(openSync(draft, "wx", 0o600));
    locate(draft);
    const file = identity(draft);
    {
      using db = new Database(draft, { readwrite: true, create: false });
      db.run("PRAGMA journal_mode=WAL");
      db.run("PRAGMA synchronous=FULL");
      db.run(`PRAGMA application_id=${LOG_APPLICATION_ID}`);
      db.run(`PRAGMA user_version=${LOG_FORMAT_VERSION}`);
      db.transaction(() => {
        for (const schema of [anchorSchema, payloadSchema, fileSchema])
          db.exec(schema);
        db.run("INSERT INTO log_home VALUES (1,?,?,0)", [path, file]);
        db.run("INSERT INTO coordinator VALUES (?,1,0)", [instanceId]);
        for (const partition of partitions)
          db.run("INSERT INTO anchor_head VALUES (?,?,0,?)", [
            instanceId,
            partition,
            EMPTY_RECOVERY_CHECKPOINT.digest,
          ]);
      }).immediate();
    }
    // Unlike a rename, a link never replaces a file that exists.
    try {
      linkSync(draft, path);
    } catch (error) {
      if (existsSync(path))
        throw new RecoveryLogFault("log-exists", path, error);
      throw error;
    }
    rmSync(draft);
    syncDirectory(path);
    // Opening it writes its first note, under the write lock like each later one.
    connect(path).close();
  } catch (error) {
    if (draft)
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(draft + suffix, { force: true });
    throw faultOf(error, given);
  }
}

function countChanges(db: Database): number {
  return Number(db.query("SELECT changes FROM log_home").values()[0]?.[0]);
}

/** The changes that the main file holds without its write-ahead log. SQLite
 * cannot read it like that after a move that was cut off. No copy is so. */
function settledChanges(path: string): number | undefined {
  try {
    using alone = openAlone(path);
    return countChanges(alone);
  } catch (error) {
    if (unreadable(error)) return undefined;
    throw error;
  }
}

const countChange = (db: Database) =>
  db.run("UPDATE log_home SET changes=changes+1");

function verifyFormat(db: Database, path: string) {
  const read = (name: string) => db.query(`PRAGMA ${name}`).values()[0]?.[0];
  if (
    read("application_id") !== LOG_APPLICATION_ID ||
    read("user_version") !== LOG_FORMAT_VERSION
  )
    throw new RecoveryLogFault("log-invalid", path);
  return read;
}

function configure(db: Database, path: string) {
  db.run("PRAGMA busy_timeout=2000");
  db.run("PRAGMA foreign_keys=ON");
  db.run("PRAGMA synchronous=FULL");
  // Purged evidence is overwritten, not only unlinked.
  db.run("PRAGMA secure_delete=ON");
  // Only `fold` moves the write-ahead log into the main file.
  db.run("PRAGMA wal_autocheckpoint=0");
  // A commit that starts the write-ahead log again also cuts off its old end.
  db.run("PRAGMA journal_size_limit=0");
  const read = verifyFormat(db, path);
  if (
    read("journal_mode") !== "wal" ||
    read("synchronous") !== 2 ||
    read("foreign_keys") !== 1 ||
    read("secure_delete") !== 1
  )
    throw new RecoveryLogFault("log-invalid", path);
}

function verifyHome(db: Database, path: string) {
  const home = db
    .query<{ path: string; file: string }, []>("SELECT path,file FROM log_home")
    .get();
  if (!home) throw new RecoveryLogFault("log-invalid", path);
  if (home.path !== path) throw new RecoveryLogFault("log-moved", path);
  // A new log, which nobody has used.
  if (!existsSync(noteFile(path)) && countChanges(db) === 0) noteChanged(path);
  if (home.file !== identity(path) || !matchesNote(path, settledChanges))
    throw new RecoveryLogFault("log-replaced", path);
}

/** Both files as this handle left them after its last write. */
interface LastWrite {
  readonly fence: RecoveryFence;
  readonly main: string;
  readonly wal: string;
}

export type SqliteLogFile = ReturnType<typeof openLogFile>;

export interface SqliteLogOptions {
  /** Receives what made the log refuse a call that answers `unavailable` or
   * `invalid-anchor-evidence`. */
  readonly onFault?: (fault: RecoveryLogFault) => void;
  /** The payload bytes that one recovery may read into memory, 512 MiB unless
   * given. Entries up to the caller's checkpoint do not count. */
  readonly maxTailBytes?: number;
}

function connect(path: string) {
  // SQLite moves the write-ahead log into the main file when the last
  // connection that can write closes. This one cannot, and it closes last, so
  // only `fold` ever changes the main file.
  const keeper = new Database(path, { readonly: true });
  let db: Database | undefined;
  try {
    verifyFormat(keeper, path);
    const opened = new Database(path, { readwrite: true, create: false });
    db = opened;
    configure(opened, path);
    opened.transaction(() => verifyHome(opened, path)).immediate();
    return {
      db: opened,
      close() {
        opened.close(true);
        keeper.close(true);
      },
    };
  } catch (error) {
    db?.close(true);
    keeper.close(true);
    throw error;
  }
}

/** Open a log that provisioning created, and refuse any other file. */
export function openLogFile(given: string, options: SqliteLogOptions = {}) {
  let path = given;
  let connection: ReturnType<typeof connect>;
  try {
    path = locate(given);
    connection = connect(path);
  } catch (error) {
    throw faultOf(error, path);
  }
  const { db, close } = connection;
  const opened = identity(path);
  let last: LastWrite | undefined;
  /** The write-ahead log still has to be emptied, perhaps of purged evidence. */
  let foldDue = false;
  let stopped = false;

  function refuse(error: unknown) {
    const fault = faultOf(error, path);
    try {
      options.onFault?.(fault);
    } catch {
      // Diagnostics cannot change the outcome.
    }
    return failure(
      fault.code === "log-missing" || fault.code === "log-replaced"
        ? "invalid-anchor-evidence"
        : "unavailable",
    );
  }

  /** Refuse for good. After a failed write nobody knows what the disk holds,
   * and a file that was replaced once is no longer this log. */
  function stop(error: unknown) {
    const refusal = refuse(error);
    if (faultOf(error, path).code !== "log-busy") stopped = true;
    return refusal;
  }

  /** The file at the path must still be the open one. Two Hubs could serve
   * otherwise, one on the open file and one on its replacement. */
  function requireInPlace() {
    const found = identity(path);
    if (found === opened) return;
    throw new RecoveryLogFault(
      found === "none" ? "log-missing" : "log-replaced",
      path,
    );
  }

  function requireCurrent(expected: RecoveryFence): RecoveryResult<void> {
    if (!validFence(expected)) return failure("invalid-input");
    const active = readFence(db, expected.instanceId);
    if (!active.ok) return active;
    return matchesFence(active.value, expected)
      ? success(undefined)
      : failure("stale-fence");
  }

  function requireNoted() {
    if (!matchesNote(path, settledChanges))
      throw new RecoveryLogFault("log-replaced", path);
  }

  /** While a fence is current, only its holder writes. So what else changed a
   * file since the last write replaced it. */
  function requireUntouched(expected: RecoveryFence) {
    if (!last || !matchesFence(last.fence, expected)) requireNoted();
    else if (last.main !== stamp(path) || last.wal !== stamp(walFile(path)))
      throw new RecoveryLogFault("log-replaced", path);
  }

  /** A write waits twice on this thread: for another writer's lock at BEGIN
   * IMMEDIATE, and for the disk at COMMIT. Each wait has its own name, so a
   * stall says which of the two it was. A read waits for neither. */
  function inTransaction<T>(
    begin: "BEGIN" | "BEGIN IMMEDIATE",
    run: () => RecoveryResult<T>,
  ): RecoveryResult<T> {
    requireInPlace();
    const writes = begin === "BEGIN IMMEDIATE";
    const step = (name: string, statement: string) =>
      writes
        ? observeLoopPass(name, () => db.run(statement))
        : db.run(statement);
    step("storage.recovery-lock-wait", begin);
    try {
      const result = run();
      if (result.ok) step("storage.recovery-flush", "COMMIT");
      return result;
    } finally {
      if (db.inTransaction) db.run("ROLLBACK");
    }
  }

  /** Move the write-ahead log into the main file and empty it. The write lock
   * is held while the main file changes and is noted, so no process can find
   * one without the other. SQLite starts the write-ahead log again at the next
   * commit, unless a reader still needs it. Its own lock waits and flushes
   * keep their names; the rest, the checkpoint above all, is the fold's. */
  function fold(fence: RecoveryFence) {
    observeLoopPass("storage.recovery-fold", () => foldNow(fence));
  }

  function foldNow(fence: RecoveryFence) {
    using folder = new Database(path, { readwrite: true, create: false });
    folder.run("PRAGMA synchronous=FULL");
    const folded = inTransaction("BEGIN IMMEDIATE", () => {
      const current = requireCurrent(fence);
      if (!current.ok) return current;
      // Never note a copy as a change of this Hub's own.
      requireNoted();
      noteChanging(path, settledChanges(path) ?? 0);
      folder.query("PRAGMA wal_checkpoint(PASSIVE)").all();
      noteChanged(path);
      return success(undefined);
    });
    if (!folded.ok) return;
    const before = walSalts(path);
    const emptied = inTransaction("BEGIN IMMEDIATE", () => {
      const current = requireCurrent(fence);
      if (current.ok) countChange(db);
      return current;
    });
    if (emptied.ok && walSalts(path) !== before) foldDue = false;
  }

  function afterCommit(fence: RecoveryFence) {
    // The first write of a run folds. An older copy of the main file then never
    // equals the one in use, whatever the copy program compares.
    if (!last || !matchesFence(last.fence, fence)) foldDue = true;
    if (walSize(path) > walLimitBytes) foldDue = true;
    try {
      if (foldDue) fold(fence);
    } finally {
      // A fold that found the log busy changed nothing, and is due again.
      last = {
        fence: { ...fence },
        main: stamp(path),
        wal: stamp(walFile(path)),
      };
    }
  }

  /** Commit what `run` accepts. A refusal rolls back. */
  function commit<T>(
    expected: RecoveryFence,
    run: () => RecoveryResult<T>,
  ): RecoveryResult<T> {
    if (stopped) return failure("unavailable");
    let main = "";
    try {
      const result = inTransaction("BEGIN IMMEDIATE", () => {
        const current = requireCurrent(expected);
        if (!current.ok) return current;
        requireUntouched(expected);
        main = stamp(path);
        const changed = run();
        if (changed.ok) countChange(db);
        return changed;
      });
      // A copy that arrived during the commit may have destroyed the entry.
      if (result.ok && stamp(path) !== main)
        throw new RecoveryLogFault("log-replaced", path);
      return result;
    } catch (error) {
      return stop(error);
    }
  }

  /** Commit as the holder of the fence, who then looks after both files. */
  function write<T>(
    expected: RecoveryFence,
    run: () => RecoveryResult<T>,
  ): RecoveryResult<T> {
    const result = commit(expected, run);
    if (!result.ok) return result;
    try {
      afterCommit(expected);
    } catch (error) {
      // The commit stands, so the caller hears of it. The next call is refused.
      stop(error);
    }
    return result;
  }

  return {
    db,
    commit,
    write,
    /** Run `emit` while no other process can move the fence. */
    hold<T>(
      expected: RecoveryFence,
      emit: () => RecoveryResult<T>,
    ): RecoveryResult<T> {
      if (stopped) return failure("unavailable");
      try {
        return inTransaction("BEGIN IMMEDIATE", () => {
          const current = requireCurrent(expected);
          if (!current.ok) return current;
          requireUntouched(expected);
          try {
            return emit();
          } catch {
            return failure("unavailable");
          }
        });
      } catch (error) {
        return stop(error);
      }
    },
    read<T>(run: () => RecoveryResult<T>, expected?: RecoveryFence) {
      if (stopped) return failure("unavailable");
      try {
        return inTransaction("BEGIN", () => {
          const current = expected
            ? requireCurrent(expected)
            : success(undefined);
          return current.ok ? run() : current;
        });
      } catch (error) {
        return refuse(error);
      }
    },
    /** The next write empties the write-ahead log of what was deleted. */
    emptyLog() {
      foldDue = true;
    },
    close() {
      try {
        if (last && !stopped) fold(last.fence);
      } catch (error) {
        refuse(error);
      } finally {
        close();
      }
    },
  };
}

export function readFence(
  db: Database,
  instanceId: string,
): RecoveryResult<RecoveryFence> {
  const row = db
    .query<CoordinatorRow, [string]>(
      "SELECT instance_id,coordinator_fence_token,recovery_epoch FROM coordinator WHERE instance_id=?",
    )
    .get(instanceId);
  if (!row) return failure("unknown-head");
  const fence = decodeFence(row);
  return fence ? success(fence) : failure("invalid-anchor-evidence");
}
