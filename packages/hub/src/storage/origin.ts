import { Database, SQLiteError } from "bun:sqlite";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import type { RecordedRun } from "../recovery-log/port.ts";
import { readAlone, unreadable } from "./alone.ts";
import { overwriteFlushed, walFlusher, walPath } from "./disk-flush.ts";
import { HubStorageError, LOCK_WAIT_MS } from "./connection.ts";
import { migrateHub } from "./schema.ts";
import { BACKUP_APPLICATION_ID, HUB_APPLICATION_ID } from "./version.ts";

// A copy can hold exactly the decisions of a crashed database, so the recovery
// position cannot tell them apart. Every commit also counts itself within the
// run of its fence. The same count is kept twice outside the database: in a
// file beside it after each commit, and in the independent log when a run
// starts and stops. Only contents are compared, never the state of files.

/** The commits that one run had made. A fence belongs to a single run. */
export interface Progress {
  readonly fence: number;
  readonly commits: number;
}

const never: Progress = { fence: 0, commits: 0 };
// About as large as SQLite lets the log grow before a checkpoint of its own.
const logLimitBytes = 4 * 1024 * 1024;

const runFile = (databasePath: string) => `${databasePath}-run`;

function behind(a: Progress, b: Progress) {
  return a.fence < b.fence || (a.fence === b.fence && a.commits < b.commits);
}

function readOrigin(db: Database) {
  const table = db
    .query(
      "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='database_origin'",
    )
    .get();
  const row = table
    ? db
        .query(
          "SELECT fence,commits,folded_fence,folded_commits FROM database_origin",
        )
        .values()[0]
    : undefined;
  if (!row) return { progress: never, folded: never };
  const [fence = 0, commits = 0, foldedFence = 0, foldedCommits = 0] =
    row.map(Number);
  return {
    progress: { fence, commits },
    folded: { fence: foldedFence, commits: foldedCommits },
  };
}

function attempt<T>(read: () => T): { value: T } | { error: unknown } {
  try {
    return { value: read() };
  } catch (error) {
    return { error };
  }
}

export interface DatabaseFiles {
  readonly progress: Progress;
  /** What the main file alone holds, when it can be read. */
  readonly main: Progress | undefined;
  /** The `backup` command wrote this file, and no restore opened it yet. */
  readonly backup: boolean;
  /** The log beside the file is another database's and must not be applied. */
  readonly foreignLog: boolean;
}

/** Open the database to read it, and wait for a lock: the last program to close
 * it locks it whole while it moves the log into the main file, which takes as
 * long as the disk does. */
export function openToRead(
  databasePath: string,
  waitMs = LOCK_WAIT_MS,
): Database {
  const db = new Database(databasePath, { readonly: true });
  db.run(`PRAGMA busy_timeout=${waitMs}`);
  return db;
}

/** Look at the files without changing them or taking a lock a writer sees. A
 * log continues the main file only if that file already holds everything that
 * was checkpointed before the log began. */
export function inspectDatabase(
  databasePath: string,
  waitMs?: number,
): DatabaseFiles {
  // The main file only moves forward, so read it after the whole.
  const whole = attempt(() => {
    using db = openToRead(databasePath, waitMs);
    return readOrigin(db);
  });
  const alone = attempt(() =>
    readAlone(databasePath, (db) => {
      const id = Number(db.query("PRAGMA application_id").values()[0]?.[0]);
      return { ...readOrigin(db), backup: id === BACKUP_APPLICATION_ID };
    }),
  );
  if ("error" in alone) {
    if ("error" in whole) throw whole.error;
    return {
      progress: whole.value.progress,
      main: undefined,
      backup: false,
      foreignLog: false,
    };
  }
  const { progress: main, backup } = alone.value;
  if ("error" in whole && !backup && !unreadable(whole.error))
    throw whole.error;
  const foreignLog =
    backup || "error" in whole || behind(main, whole.value.folded);
  return {
    progress: foreignLog || "error" in whole ? main : whole.value.progress,
    main,
    backup,
    foreignLog,
  };
}

/** The count beside the database. A file that cannot be read proves nothing,
 * just as a missing one. */
export function readRun(databasePath: string): Progress | undefined {
  const text = attempt(() => readFileSync(runFile(databasePath), "utf8"));
  if ("error" in text) return undefined;
  const [, fence, commits] = /^(\d+) (\d+) *\n$/.exec(text.value) ?? [];
  return fence && commits
    ? { fence: Number(fence), commits: Number(commits) }
    : undefined;
}

/** Whether a database at `progress` is the one the last run wrote, and not a
 * copy of it. A stopped run has a final count in the independent log. After a
 * crash the file beside the database has the count, or lacks the last commit.
 * A run that made only its first commit died before it served. Anything else,
 * also a missing file, is unclear. */
export function isLastRun(
  databasePath: string,
  recorded: RecordedRun | undefined,
  inspect: () => Progress | undefined,
): boolean {
  const before = readRun(databasePath);
  const progress = inspect();
  if (!progress) return false;
  const { fence, commits } = progress;
  const last = recorded?.coordinatorFenceToken ?? 0;
  if (fence > last) return commits === 0;
  if (fence < last) return false;
  if (!recorded) return true;
  if (recorded.stoppedCommits !== null)
    // A power cut during a stop can keep its number in the log and lose the
    // empty commit it counts. The file has that number only after the commit.
    return (
      commits === recorded.stoppedCommits ||
      (commits === recorded.stoppedCommits - 1 &&
        before?.fence === fence &&
        before.commits === commits)
    );
  // A Hub that still serves may commit between these reads.
  const after = readRun(databasePath);
  return (
    before?.fence === fence &&
    after?.fence === fence &&
    before.commits <= commits &&
    commits <= after.commits + 1
  );
}

export const sameDatabase = (
  databasePath: string,
  recorded: RecordedRun | undefined,
  waitMs?: number,
) =>
  isLastRun(databasePath, recorded, () => {
    const { progress, main, foreignLog } = inspectDatabase(
      databasePath,
      waitMs,
    );
    return main && !foreignLog ? progress : undefined;
  });

/** SQLITE_READONLY_ROLLBACK: a transaction that a kill or a power failure cut
 * off stands beside the file, and only a writer can undo it. */
const cutOff = (error: unknown) =>
  error instanceof SQLiteError && error.errno === 776;

/** Whether a transaction was cut off in a database that no Hub ever served
 * from, as far as the files here can tell. Only provisioning and the first
 * start use such transactions: a Hub that serves keeps a write-ahead log and
 * the count of its commits. Whatever speaks for a used database, or for a copy
 * of one put beside an old journal, says no. This changes nothing. */
export function isCutOffUnused(databasePath: string): boolean {
  const whole = attempt(() => {
    using db = openToRead(databasePath);
    return db.query("SELECT 1 FROM main.sqlite_schema").get();
  });
  if (!("error" in whole) || !cutOff(whole.error)) return false;
  if (
    existsSync(runFile(databasePath)) ||
    (statSync(`${databasePath}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0
  )
    return false;
  const used = attempt(() =>
    readAlone(databasePath, (db) => {
      const id = Number(db.query("PRAGMA application_id").values()[0]?.[0]);
      if (id === BACKUP_APPLICATION_ID) return true;
      if (readOrigin(db).progress.fence > 0) return true;
      const heads = db
        .query("SELECT 1 FROM main.sqlite_schema WHERE name='partition_head'")
        .get();
      return Boolean(
        heads &&
          db.query("SELECT 1 FROM partition_head WHERE applied_seq>0").get(),
      );
    }),
  );
  // Pages that do not fit each other yet are what provisioning leaves. Any
  // other error, such as one of the disk, proves nothing.
  return "error" in used ? unreadable(used.error) : !used.value;
}

/** Make the main file of a copy a database of its own. The caller holds a new
 * recovery epoch, so a stop after this still leaves a copy to restore. A
 * backup of an earlier schema is upgraded while it is still marked as one. */
export function admitAlone(databasePath: string, backup: boolean) {
  for (const suffix of ["-wal", "-shm"])
    rmSync(databasePath + suffix, { force: true });
  if (backup) {
    using db = new Database(databasePath, { readwrite: true, strict: true });
    migrateHub(db, undefined, BACKUP_APPLICATION_ID);
  }
  writeApplicationId(databasePath, HUB_APPLICATION_ID);
}

/** Mark a closed database file. One write inside one sector cannot be half
 * done, and it needs no journal that a crash could leave behind. */
export function writeApplicationId(databasePath: string, id: number) {
  const file = openSync(databasePath, "r+");
  try {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(id);
    writeSync(file, bytes, 0, 4, 68);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

// The fixed width leaves no moment with a partial file when it is overwritten.
const runText = ({ fence, commits }: Progress) =>
  `${`${fence} ${commits}`.padEnd(40)}\n`;

export function writeRun(databasePath: string, progress: Progress) {
  // A new run replaces whatever an earlier one, or another program, left.
  if (progress.commits === 0)
    rmSync(runFile(databasePath), { recursive: true, force: true });
  const file = openSync(
    runFile(databasePath),
    constants.O_RDWR | constants.O_CREAT,
    0o600,
  );
  try {
    writeSync(file, runText(progress), 0);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** The file and its last change. No copy over the file can set this back. */
function stamp(databasePath: string): string | undefined {
  const file = statSync(databasePath, { bigint: true, throwIfNoEntry: false });
  return file && `${file.ino}:${file.birthtimeNs}:${file.ctimeNs}:${file.size}`;
}

/** Make every commit of one run. Nothing else may commit to the database: a
 * commit that does not count itself would pass for one of a copy. */
export function runCommits(
  sqlite: Database,
  databasePath: string,
  fence: number,
  main: Progress | undefined,
) {
  let commits = -1;
  let known = stamp(databasePath);
  let folded = readOrigin(sqlite).folded;
  const wal = walFlusher(databasePath);
  const logPath = walPath(databasePath);
  if (main && behind(folded, main)) folded = main;
  sqlite.run("PRAGMA wal_autocheckpoint=0");

  /** Move the log into the main file. A reader, such as a running backup, can
   * prevent that for a while. The log then keeps growing. */
  function fold(progress: Progress) {
    const [busy] = observeLoopPass(
      "storage.wal-checkpoint",
      () => sqlite.query("PRAGMA wal_checkpoint(TRUNCATE)").values()[0] ?? [],
    );
    if (Number(busy) === 0) folded = progress;
  }
  fold(readOrigin(sqlite).progress);
  known = stamp(databasePath);

  /** Whether no other program has changed the main file. */
  const unchanged = () => known !== undefined && stamp(databasePath) === known;
  const isLogFull = () =>
    (statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > logLimitBytes;

  /** Fold a full log. One that cannot be folded now stays for the next commit
   * or reader, and one beside a replaced file stays for good. */
  function foldFull(progress: Progress) {
    if (!isLogFull() || !unchanged()) return;
    try {
      fold(progress);
    } catch {
      // Every commit stands in the log.
    } finally {
      known = stamp(databasePath);
    }
  }

  /** Commit the open transaction with its number in this run. */
  function commitCounted() {
    // The copy can arrive while a decision waits for the independent log.
    if (!unchanged())
      throw new HubStorageError(
        "invalid-database",
        "The Hub database file was replaced",
      );
    const next = { fence, commits: commits + 1 };
    sqlite.run(
      `INSERT INTO database_origin VALUES (1,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET
        fence=excluded.fence,commits=excluded.commits,
        folded_fence=excluded.folded_fence,folded_commits=excluded.folded_commits`,
      [next.fence, next.commits, folded.fence, folded.commits],
    );
    observeLoopPass("storage.local-flush", () => sqlite.run("COMMIT"));
    commits = next.commits;
    return next;
  }

  return {
    unchanged,
    isLogFull,
    /** From here on only `commitServing` commits, and it flushes by itself. */
    serve: () => void sqlite.run("PRAGMA synchronous=NORMAL"),
    close: wal.close,
    /** Commit while the Hub serves. Readers see the commit when `committed`
     * runs, in the caller's turn. The promise keeps the order of the flushes,
     * the database and then the run file, and whoever asked for the decision
     * hears of it only after both. The caller starts no other commit before.
     * The commit that ends a run leaves a full log to the next start. */
    async commitServing(committed?: (commits: number) => void, ends = false) {
      const next = observeLoopPass("storage.local-commit", commitCounted);
      committed?.(next.commits);
      await wal.flush("storage.local-flush");
      try {
        await overwriteFlushed(
          runFile(databasePath),
          runText(next),
          "storage.run-file-flush",
        );
      } catch {
        // The commit stands, and at worst the start after a crash asks for a
        // restore.
      }
      if (!ends) foldFull(next);
      return next.commits;
    },
    /** Fold a full log between two commits. */
    foldFullLog() {
      if (commits >= 0) foldFull({ fence, commits });
    },
    /** Commit before the Hub serves, and wait for the disk on this thread. */
    commit() {
      return observeLoopPass("storage.local-commit", () => {
        const next = commitCounted();
        try {
          // The run file's fsync is a second flush, apart from the COMMIT.
          observeLoopPass("storage.run-file-flush", () =>
            writeRun(databasePath, next),
          );
          if (commits === 0 || isLogFull()) fold(next);
        } catch (error) {
          // A run may not serve without its file. Later the commit stands, and
          // at worst the start after a crash asks for a restore.
          if (commits === 0) throw error;
        } finally {
          known = stamp(databasePath);
        }
        return commits;
      });
    },
  };
}
