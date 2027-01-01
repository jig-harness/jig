import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import { openAlone, unreadable } from "../storage/alone.ts";
import { walFlusher } from "../storage/disk-flush.ts";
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
  buildCopyFromSource,
  type CopyOptions,
  type CopySupport,
  reconcileCopyOnOpen,
  syncSqliteRecoveryCopyWith,
} from "./sqlite-copy.ts";
import {
  dropDraft,
  dropDraftName,
  placeDraft,
  settleDraft,
} from "./sqlite-draft.ts";
import { holdsHistoryOf } from "./sqlite-history.ts";
import {
  faultOf,
  identity,
  locate,
  LossyWay,
  matchesNote,
  noteChanged,
  noteChanging,
  noteFile,
  NoWholeLog,
  PairFault,
  PoorerCopy,
  RecoveryLogFault,
  rewriteWal,
  stamp,
  syncDirectory,
  UnusableCopy,
} from "./sqlite-place.ts";
import { isWhole } from "./sqlite-whole.ts";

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
      settleDraft(db, draft);
    }
    placeDraft(draft, path, 0);
    syncDirectory(path);
    // Opening it writes its first note, under the write lock like each later one.
    connect(path).close();
  } catch (error) {
    if (draft) dropDraft(draft);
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

const LOCK_WAIT = "PRAGMA busy_timeout=2000";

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
  db.run(LOCK_WAIT);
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
  if (!home || !Number.isSafeInteger(countChanges(db)))
    throw new RecoveryLogFault("log-invalid", path);
  if (home.path !== path) throw new RecoveryLogFault("log-moved", path);
  // A new log, which nobody has used.
  if (!existsSync(noteFile(path)) && countChanges(db) === 0) noteChanged(path);
  if (home.file !== identity(path) || !matchesNote(path, settledChanges))
    throw new RecoveryLogFault("log-replaced", path);
  dropDraftName(path, settledChanges);
}

/** Make a private copy of a log readable at its own path, whichever log it is
 * a copy of. Only a rehearsal may do this, on a copy that it deletes: a Hub
 * that served from such a file would have lost the log's own proof. */
export function adoptRehearsalCopy(given: string) {
  try {
    const path = locate(given);
    {
      using db = new Database(path, { readwrite: true, create: false });
      verifyFormat(db, path);
      db.run("PRAGMA journal_mode=WAL");
      db.run("UPDATE log_home SET path=?,file=?", [path, identity(path)]);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    noteChanged(path);
  } catch (error) {
    throw faultOf(error, given);
  }
}

/** Both files as this handle left them after its last write. */
interface LastWrite {
  readonly fence: RecoveryFence;
  readonly main: string;
  readonly wal: string;
  readonly copyMain?: string;
  readonly copyWal?: string;
}

export type SqliteLogFile = ReturnType<typeof openLogFile>;

export interface SqliteLogOptions extends CopyOptions {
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
    // Another program that closes the log locks it for a moment.
    keeper.run(LOCK_WAIT);
    verifyFormat(keeper, path);
    const opened = new Database(path, { readwrite: true, create: false });
    db = opened;
    configure(opened, path);
    opened.transaction(() => verifyHome(opened, path)).immediate();
    return {
      db: opened,
      /** Reads what was committed, also while `db` is in a transaction. */
      keeper,
      close() {
        opened.close(true);
        keeper.close(true);
      },
    };
  } catch (error) {
    closeAll([() => db?.close(true), () => keeper.close(true)]);
    throw error;
  }
}

/** Close what a failed opening has opened, or end what a failed write has begun.
 * The error that ended it is the one to report, so one of a close is not. */
function closeAll(closes: readonly (() => void)[]) {
  for (const close of closes)
    try {
      close();
    } catch {
      // The next one still has to close.
    }
}

/** Whether a file is no log at all or damaged. A file that cannot be read just
 * now throws. */
function isUnusable(path: string): boolean {
  try {
    using db = new Database(path, { readonly: true });
    db.run(LOCK_WAIT);
    db.run("BEGIN");
    verifyFormat(db, path);
    return !isWhole(db, path);
  } catch (error) {
    if (faultOf(error, path).code === "log-invalid") return true;
    throw error;
  }
}

/** Ask something of two files. One that cannot be read far enough tells of
 * nothing. One whose format is damaged still tells of all that can be read. */
function ask(
  one: string,
  other: string,
  question: (one: Database, other: Database) => boolean,
): boolean {
  try {
    using db = new Database(one, { readonly: true });
    using beside = new Database(other, { readonly: true });
    return question(db, beside);
  } catch (error) {
    if (faultOf(error, one).code === "log-invalid") return false;
    throw error;
  }
}

/** Whether one of the two files tells of anything that the other one lacks. */
const tellsMore = (one: string, other: string) =>
  ask(one, other, (db, beside) => !holdsHistoryOf(db, one, beside, other));

/** Whether a copy counts more changes than its log, which never happens to the
 * two files of one Hub. A copy that lost its count says nothing. */
const countsMore = (copyPath: string, path: string) =>
  ask(copyPath, path, (copy, log) => countChanges(copy) > countChanges(log));

/** Whether a file opens as the Hub left it. A log is only made from such a copy. */
function isAsLeft(path: string): boolean {
  try {
    connect(path).close();
    return true;
  } catch (error) {
    const { code } = faultOf(error, path);
    if (["log-invalid", "log-replaced", "log-moved"].includes(code))
      return false;
    throw error;
  }
}

/** What a refusal of a log and its copy means for the operator. An error of
 * SQLite while the two are compared does not say which of them it met, and a
 * difference does not say which of them lost something. So this asks of each
 * file whether it is whole and holds all that the other one tells of. Only then
 * may the other one be made again from it without a word about what is lost. */
function faultOfPair(
  fault: RecoveryLogFault,
  path: string,
  copyGiven: string,
  hasOpened: boolean,
): RecoveryLogFault {
  if (!["log-invalid", "log-replaced", "log-behind-copy"].includes(fault.code))
    return fault;
  try {
    const copyPath = locate(copyGiven);
    if (copyPath === path) return fault;
    const isCopyUnusable = isUnusable(copyPath);
    const isLogWhole = hasOpened && !isUnusable(path);
    if (isLogWhole && !tellsMore(copyPath, path) && !countsMore(copyPath, path))
      return isCopyUnusable
        ? new UnusableCopy(copyPath, fault)
        : new PoorerCopy(copyPath, fault);
    // Every refusal that stands here names `rebuild-log`.
    if (!isCopyUnusable && isAsLeft(copyPath))
      return tellsMore(path, copyPath)
        ? new LossyWay(fault, "copy")
        : new PairFault(fault.code, fault.path, fault);
    return isLogWhole ? new LossyWay(fault, "log") : new NoWholeLog(fault);
  } catch (error) {
    // Without all answers no step is safe to name. Who runs the command again
    // may get them. Without a copy the first refusal stands.
    const met = faultOf(error, copyGiven);
    return ["log-busy", "log-unavailable"].includes(met.code) ? met : fault;
  }
}

/** Open the log and its copy, or neither. SQLite folds a log whose connections
 * nobody closed when the process ends, without a note, and the next start would
 * refuse it. */
function connectBoth(given: string, options: CopyOptions) {
  const { copyPath: copyGiven, leaveCopy = false } = options;
  const closes: (() => void)[] = [];
  const open = (path: string) => {
    const connection = connect(path);
    closes.unshift(connection.close);
    return {
      ...connection,
      path,
      opened: identity(path),
      wal: walFlusher(path),
    };
  };
  let at = given;
  let path: string | undefined;
  let hasOpened = false;
  try {
    path = locate(given);
    at = path;
    const log = open(path);
    hasOpened = true;
    if (copyGiven === undefined) return { log, needsFold: false };
    at = copyGiven;
    const copyPath = locate(copyGiven);
    at = copyPath;
    if (copyPath === path) throw new RecoveryLogFault("log-replaced", copyPath);
    const copy = open(copyPath);
    at = path;
    const { needsFold } = reconcileCopyOnOpen(log.db, copy.db, path, copyPath, {
      countChanges,
      settledChanges,
      leaveCopy,
    });
    if (!leaveCopy) return { log, copy, needsFold };
    closes.shift();
    copy.wal.close();
    copy.close();
    return { log, needsFold };
  } catch (error) {
    closeAll(closes);
    const fault = faultOf(error, at);
    throw path === undefined || copyGiven === undefined
      ? fault
      : faultOfPair(fault, path, copyGiven, hasOpened);
  }
}

function copySupport(): CopySupport {
  return {
    applicationId: LOG_APPLICATION_ID,
    formatVersion: LOG_FORMAT_VERSION,
    walFile,
    connect,
    countChanges,
    settledChanges,
  };
}

/** Open a log that provisioning created, and refuse any other file. */
export function openLogFile(given: string, options: SqliteLogOptions = {}) {
  const { log, copy, needsFold } = connectBoth(given, options);
  const { path, close, keeper, opened, wal, db: primary } = log;
  const copyPath = copy?.path;
  const copyDb = copy?.db;
  const copyOpened = copy?.opened;
  const copyWal = copy?.wal;
  const db =
    copyDb && copyPath ? mirroredDb(primary, copyDb, copyPath) : primary;
  let foldDue = needsFold;
  /** Purged evidence still stands in the write-ahead log. */
  let evidenceLeft = false;
  let last: LastWrite | undefined;
  let stopped = false;
  let closing = false;
  /** Pending while a write waits for the disk between its two commits, or
   * before it is acknowledged. Nothing else may use the connections then. */
  let writing: Promise<void> | undefined;

  /** Run in this very turn, unless a write is waiting for the disk. */
  const whenIdle = <T>(run: () => T): T | Promise<T> =>
    writing ? writing.then(() => whenIdle(run)) : run();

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

  /** The copy must also be the open file at its path. */
  function requireCopyInPlace() {
    if (copyPath === undefined || copyOpened === undefined) return;
    const found = identity(copyPath);
    if (found === copyOpened) return;
    throw new RecoveryLogFault(
      found === "none" ? "log-missing" : "log-replaced",
      copyPath,
    );
  }

  /** The file at the path must still be the open one. Two Hubs could serve
   * otherwise, one on the open file and one on its replacement. */
  function requireInPlace() {
    const found = identity(path);
    if (found === opened) {
      requireCopyInPlace();
      return;
    }
    throw new RecoveryLogFault(
      found === "none" ? "log-missing" : "log-replaced",
      path,
    );
  }

  function requireCurrent(
    expected: RecoveryFence,
    reader: Database = db,
  ): RecoveryResult<void> {
    if (!validFence(expected)) return failure("invalid-input");
    const active = readFence(reader, expected.instanceId);
    if (!active.ok) return active;
    return matchesFence(active.value, expected)
      ? success(undefined)
      : failure("stale-fence");
  }

  function requireNoted() {
    if (!matchesNote(path, settledChanges))
      throw new RecoveryLogFault("log-replaced", path);
    if (copyPath !== undefined && !matchesNote(copyPath, settledChanges))
      throw new RecoveryLogFault("log-replaced", copyPath);
  }

  /** While a fence is current, only its holder writes. So what else changed a
   * file since the last write replaced it. */
  function requireUntouched(expected: RecoveryFence) {
    if (!last || !matchesFence(last.fence, expected)) {
      requireNoted();
      return;
    }
    if (last.main !== stamp(path) || last.wal !== stamp(walFile(path)))
      throw new RecoveryLogFault("log-replaced", path);
    if (
      copyPath !== undefined &&
      (last.copyMain !== stamp(copyPath) ||
        last.copyWal !== stamp(walFile(copyPath)))
    )
      throw new RecoveryLogFault("log-replaced", copyPath);
  }

  /** The error after which one of the two files stayed in its transaction. No
   * other one can begin then, and this error is the reason to report. */
  let unended: { readonly error: unknown } | undefined;
  function requireEnded() {
    if (unended) throw unended.error;
  }

  /** A write waits twice on this thread: for another writer's lock at BEGIN
   * IMMEDIATE, and for the disk at COMMIT. Each wait has its own name, so a
   * stall says which of the two it was. A read waits for neither. The copy's
   * own waits have names of their own inside these (`mirroredDb`). */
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
    requireEnded();
    step("storage.recovery-lock-wait", begin);
    const rollBack = () => {
      if (db.inTransaction) db.run("ROLLBACK");
    };
    try {
      const result = run();
      if (result.ok) step("storage.recovery-flush", "COMMIT");
      rollBack();
      return result;
    } catch (error) {
      // SQLite ends the transaction itself on the file that met a disk error,
      // and then calls this an error, which must not hide the first one.
      try {
        rollBack();
      } catch {
        unended = { error };
      }
      throw error;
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
    using copyFolder =
      copyPath === undefined
        ? undefined
        : new Database(copyPath, { readwrite: true, create: false });
    copyFolder?.run("PRAGMA synchronous=FULL");
    const folded = inTransaction("BEGIN IMMEDIATE", () => {
      const current = requireCurrent(fence);
      if (!current.ok) return current;
      // Never note a copy as a change of this Hub's own.
      requireUntouched(fence);
      requireNoted();
      noteChanging(path, settledChanges(path) ?? 0);
      folder.query("PRAGMA wal_checkpoint(PASSIVE)").all();
      noteChanged(path);
      if (copyFolder && copyPath !== undefined) {
        try {
          observeLoopPass("storage.recovery-copy-fold", () => {
            noteChanging(copyPath, settledChanges(copyPath) ?? 0);
            copyFolder.query("PRAGMA wal_checkpoint(PASSIVE)").all();
            noteChanged(copyPath);
          });
        } catch (error) {
          throw faultOf(error, copyPath);
        }
      }
      return success(undefined);
    });
    if (!folded.ok) return;
    const before = walSalts(path);
    const copyBefore = copyPath === undefined ? undefined : walSalts(copyPath);
    const emptied = inTransaction("BEGIN IMMEDIATE", () => {
      const current = requireCurrent(fence);
      if (current.ok) countChange(db);
      return current;
    });
    const copyEmptied =
      copyPath === undefined || walSalts(copyPath) !== copyBefore;
    if (emptied.ok && walSalts(path) !== before && copyEmptied)
      foldDue = evidenceLeft = false;
  }

  /** Both files as they are now, after a write under this fence. */
  const written = (fence: RecoveryFence): LastWrite => ({
    fence: { ...fence },
    main: stamp(path),
    wal: stamp(walFile(path)),
    ...(copyPath === undefined
      ? {}
      : { copyMain: stamp(copyPath), copyWal: stamp(walFile(copyPath)) }),
  });

  function afterCommit(fence: RecoveryFence) {
    if (
      walSize(path) > walLimitBytes ||
      (copyPath !== undefined && walSize(copyPath) > walLimitBytes)
    )
      foldDue = true;
    if (!foldDue) return;
    try {
      fold(fence);
    } finally {
      // A fold that found the log busy changed nothing, and is due again.
      last = written(fence);
    }
  }

  /** Run one write inside the transaction that was just begun. */
  function decide<T>(
    expected: RecoveryFence,
    run: () => RecoveryResult<T>,
  ): RecoveryResult<T> {
    const current = requireCurrent(expected);
    if (!current.ok) return current;
    requireUntouched(expected);
    const changed = run();
    if (changed.ok) countChange(db);
    return changed;
  }

  const mainFiles = () => ({
    main: stamp(path),
    copyMain: copyPath === undefined ? "" : stamp(copyPath),
  });

  /** A copy that arrived during the commit may have destroyed the entry. */
  function requireSameFiles(before: ReturnType<typeof mainFiles>) {
    const { main, copyMain } = mainFiles();
    if (main !== before.main) throw new RecoveryLogFault("log-replaced", path);
    if (copyPath !== undefined && copyMain !== before.copyMain)
      throw new RecoveryLogFault("log-replaced", copyPath);
    requireInPlace();
  }

  function requireDurable() {
    observeLoopPass("storage.recovery-flush", () => rewriteWal(path));
    if (copyPath !== undefined)
      observeLoopPass("storage.recovery-copy-flush", () =>
        rewriteWal(copyPath),
      );
  }

  /** Commit the move of the fence, if `run` accepts it. A refusal rolls back.
   * Every start does this before it relies on the log, and no Hub that still
   * serves has a use for the write-ahead log as it left it from here on. */
  function commit<T>(
    expected: RecoveryFence,
    run: () => RecoveryResult<T>,
  ): RecoveryResult<T> {
    if (stopped) return failure("unavailable");
    let files = { main: "", copyMain: "" };
    try {
      const result = inTransaction("BEGIN IMMEDIATE", () => {
        files = mainFiles();
        const result = decide(expected, run);
        if (result.ok) requireDurable();
        return result;
      });
      if (result.ok) requireSameFiles(files);
      return result;
    } catch (error) {
      return stop(error);
    }
  }

  /** SQLite leaves the flush after a commit to `walFlusher` under NORMAL. Every
   * other transaction keeps FULL. */
  const flushAtCommit = (level: "FULL" | "NORMAL") =>
    db.run(`PRAGMA synchronous=${level}`);

  /** Commit the open transaction on the copy and wait for its disk. */
  async function commitCopy(flush: (wait: string) => Promise<void>) {
    try {
      observeLoopPass("storage.recovery-copy-flush", () =>
        copyDb?.run("COMMIT"),
      );
      const copyWalStamp = stamp(walFile(copyPath ?? ""));
      await flush("storage.recovery-copy-flush");
      return copyWalStamp;
    } catch (error) {
      throw faultOf(error, copyPath ?? path);
    }
  }

  /** Commit what `run` accepts and wait for the disk off this thread, the log
   * first and then its copy. The copy commits only once the log is durable, so
   * a power cut never leaves an entry in the copy alone. */
  async function commitFlushed<T>(
    expected: RecoveryFence,
    run: () => RecoveryResult<T>,
  ): Promise<RecoveryResult<T>> {
    requireEnded();
    const ends = [
      ...[primary, copyDb].map((one) => () => {
        if (one?.inTransaction) one.run("ROLLBACK");
      }),
      () => flushAtCommit("FULL"),
    ];
    const end = <Value>(value: Value) => {
      for (const one of ends) one();
      return value;
    };
    flushAtCommit("NORMAL");
    try {
      requireInPlace();
      observeLoopPass("storage.recovery-lock-wait", () =>
        db.run("BEGIN IMMEDIATE"),
      );
      const files = mainFiles();
      const result = decide(expected, run);
      if (!result.ok) return end(result);
      observeLoopPass("storage.recovery-flush", () => primary.run("COMMIT"));
      // What changes the files from here on is not this write.
      let done = written(expected);
      await wal.flush("storage.recovery-flush");
      if (copyWal) done = { ...done, copyWal: await commitCopy(copyWal.flush) };
      requireSameFiles(files);
      // The first write of a run folds. An older copy of the main file then
      // never equals the one in use, whatever the copy program compares.
      if (!last || !matchesFence(last.fence, expected)) foldDue = true;
      last = done;
      return end(result);
    } catch (error) {
      closeAll(ends);
      throw error;
    }
  }

  /** Commit as the holder of the fence, who then looks after both files. The
   * write that ends a run leaves the write-ahead log to the first write of the
   * next one, unless purged evidence is in it. */
  async function write<T>(
    expected: RecoveryFence,
    run: () => RecoveryResult<T>,
    ends = false,
  ): Promise<RecoveryResult<T>> {
    while (writing) await writing;
    if (stopped || closing) return failure("unavailable");
    const turn = Promise.withResolvers<void>();
    writing = turn.promise;
    const begun = last !== undefined && matchesFence(last.fence, expected);
    try {
      const result = await commitFlushed(expected, run);
      if (!result.ok || (ends && begun && !evidenceLeft)) return result;
      try {
        afterCommit(expected);
      } catch (error) {
        // The commit stands, so the caller hears of it. The next call is refused.
        stop(error);
      }
      return result;
    } catch (error) {
      return stop(error);
    } finally {
      writing = undefined;
      turn.resolve();
    }
  }

  function hold<T>(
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
  }

  /** Whether the fence is current, for a caller that sends nothing under it.
   * While a write waits for the disk it does not wait along: another start that
   * moved the fence committed that, and the keeper sees every commit. */
  function check<T>(
    expected: RecoveryFence,
    run: () => RecoveryResult<T>,
  ): RecoveryResult<T> {
    if (!writing) return hold(expected, run);
    if (stopped) return failure("unavailable");
    try {
      requireInPlace();
      const current = requireCurrent(expected, keeper);
      return current.ok ? run() : current;
    } catch (error) {
      return refuse(error);
    }
  }

  function read<T>(
    run: () => RecoveryResult<T>,
    expected?: RecoveryFence,
  ): RecoveryResult<T> {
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
  }

  function closeNow() {
    try {
      if (evidenceLeft && last && !stopped) fold(last.fence);
    } catch (error) {
      refuse(error);
    } finally {
      wal.close();
      copyWal?.close();
      copy?.close();
      close();
    }
  }

  return {
    db,
    isStopped: () => stopped,
    commit,
    write,
    check,
    /** Run `emit` while no other process can move the fence. */
    hold: <T>(expected: RecoveryFence, emit: () => RecoveryResult<T>) =>
      whenIdle(() => hold(expected, emit)),
    read: <T>(run: () => RecoveryResult<T>, expected?: RecoveryFence) =>
      whenIdle(() => read(run, expected)),
    /** The next write empties the write-ahead log of what was deleted. */
    emptyLog() {
      foldDue = evidenceLeft = true;
    },
    /** Leaves the write-ahead log to the next run, which finds it as after a
     * crash. A write that still waits for the disk ends first. One that waits for
     * its turn has changed nothing, and is refused. */
    close() {
      closing = true;
      if (writing) void writing.then(closeNow);
      else closeNow();
    },
  };
}

/** The copy is on another disk, so its waits are named apart from the log's. */
const copyWaits = new Map([
  ["BEGIN IMMEDIATE", "storage.recovery-copy-lock-wait"],
  ["COMMIT", "storage.recovery-copy-flush"],
]);

/** Runs every write on both files. The copy reaches the disk before the primary
 * transaction is acknowledged. */
function mirroredDb(
  primary: Database,
  copy: Database,
  copyPath: string,
): Database {
  return new Proxy(primary, {
    get(target, property, receiver) {
      if (property === "run") {
        return (sql: string, ...params: unknown[]) => {
          const result = target.run(sql, ...(params as never[]));
          try {
            const onCopy = () => copy.run(sql, ...(params as never[]));
            const wait = copyWaits.get(sql);
            if (wait) observeLoopPass(wait, onCopy);
            else onCopy();
          } catch (error) {
            const begin = /^\s*BEGIN\b/i.test(sql);
            const commit = /^\s*COMMIT\b/i.test(sql);
            if (begin) {
              try {
                target.run("ROLLBACK");
              } catch {
                // The primary transaction is already gone.
              }
            } else if (commit) {
              try {
                copy.run("ROLLBACK");
              } catch {
                // The copy transaction is already gone.
              }
            }
            throw faultOf(error, copyPath);
          }
          return result;
        };
      }
      if (property === "inTransaction")
        return Boolean(target.inTransaction) || Boolean(copy.inTransaction);
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Bring an existing copy up to the log's state, keeping the copy's path,
 * identity and note. A copy misses only entries that the log already holds. */
export function syncSqliteRecoveryCopy(sourceGiven: string, copyGiven: string) {
  syncSqliteRecoveryCopyWith(sourceGiven, copyGiven, copySupport());
}

/** Make a new copy of the log at another path. */
export function createSqliteRecoveryCopy(
  sourceGiven: string,
  copyGiven: string,
) {
  buildCopyFromSource(sourceGiven, copyGiven, copySupport());
}

/** Rebuild a lost log from its synchronous copy, advancing its recovery epoch
 * in the draft before linking the log into place, then bringing the copy to
 * the new epoch. */
export function rebuildSqliteRecoveryLogFile(
  logPath: string,
  copyPath: string,
  instanceId: string,
): RecoveryResult<RecoveryFence> {
  const support = copySupport();
  const rebuilt = buildCopyFromSource(copyPath, logPath, support, instanceId);
  if (!rebuilt.ok) return rebuilt;
  syncSqliteRecoveryCopyWith(logPath, copyPath, support);
  return rebuilt;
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
