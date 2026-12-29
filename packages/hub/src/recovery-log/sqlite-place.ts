import { SQLiteError } from "bun:sqlite";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statfsSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { rewriteFlushed, settleFlushed } from "../storage/disk-flush.ts";

// SQLite proves that its pages are whole, never that they are the newest ones.
// So the log says which file it is, and a note beside it says how this file
// looked after the last change that the Hub made. No copy can have both.

/** Why a recovery log in a file is refused, or stopped taking entries. */
export const LOG_FAULT_CODES = [
  "log-missing",
  "log-exists",
  "log-leftovers",
  "log-invalid",
  "log-moved",
  "log-replaced",
  "log-insecure",
  "log-on-network",
  "log-behind-copy",
  "log-busy",
  "log-full",
  "log-unavailable",
] as const;
export type LogFaultCode = (typeof LOG_FAULT_CODES)[number];

export class RecoveryLogFault extends Error {
  readonly code: LogFaultCode;
  readonly path: string;

  constructor(code: LogFaultCode, path: string, cause?: unknown) {
    super(`${code}: ${path}`, { cause });
    this.name = "RecoveryLogFault";
    this.code = code;
    this.path = path;
  }
}

/** A refusal that rests on a look at both the log and its copy. A read that
 * failed during that look can have changed what it found. */
export class PairFault extends RecoveryLogFault {}

/** The synchronous copy is damaged or no log. No damage was found in the log itself. */
export class UnusableCopy extends PairFault {
  constructor(copyPath: string, cause: unknown) {
    super("log-invalid", copyPath, cause);
    this.name = "UnusableCopy";
  }
}

/** The synchronous copy looks whole by itself, but lost something or was put
 * back. The log beside it is whole and holds all that the copy tells of. */
export class PoorerCopy extends PairFault {
  constructor(copyPath: string, cause: unknown) {
    super("log-replaced", copyPath, cause);
    this.name = "PoorerCopy";
  }
}

/** One of the two files is whole, but the other one tells of something that it
 * lacks. Nothing in the files shows whether the Hub ever acknowledged that, so
 * only a person can decide to go on with the whole one. */
export class LossyWay extends PairFault {
  readonly source: "log" | "copy";
  constructor(fault: RecoveryLogFault, source: "log" | "copy") {
    super(fault.code, fault.path, fault);
    this.name = "LossyWay";
    this.source = source;
  }
}

/** Neither the log nor its copy is a whole file that a command could make the
 * other one from. */
export class NoWholeLog extends PairFault {
  /** Only the copy was looked at, because there is no log. */
  readonly isAlone: boolean;
  constructor(fault: RecoveryLogFault, isAlone = false) {
    super(fault.code, fault.path, fault);
    this.name = "NoWholeLog";
    this.isAlone = isAlone;
  }
}

/** Whether a refusal may come from a read that failed and not from what the file
 * holds. SQLite reports a read that ends with EIO inside a statement as
 * SQLITE_CORRUPT, exactly like a damaged page. */
export function mayBeFailedRead(fault: RecoveryLogFault): boolean {
  let at: unknown = fault;
  while (at instanceof RecoveryLogFault) at = at.cause;
  const primary = at instanceof SQLiteError ? at.errno & 0xff : undefined;
  if (primary === 11) return true;
  // Any other error of SQLite is certain about the one file that it was met in.
  if (fault instanceof NoWholeLog && fault.isAlone)
    return primary === undefined;
  return fault instanceof PairFault;
}

/** The fault behind an error of SQLite or of the file system. */
export function faultOf(error: unknown, path: string): RecoveryLogFault {
  if (error instanceof RecoveryLogFault) return error;
  if (error instanceof SQLiteError) {
    // SQLite puts the primary result in the low byte of an extended result.
    const primary = error.errno & 0xff;
    if (primary === 5 || primary === 6)
      return new RecoveryLogFault("log-busy", path, error);
    // 1 is a statement that does not fit the tables. The Hub's own statements
    // never change, so the tables are not those of a log.
    if (primary === 1 || primary === 11 || primary === 26)
      return new RecoveryLogFault("log-invalid", path, error);
    if (primary === 13) return new RecoveryLogFault("log-full", path, error);
  }
  const code = error instanceof Error && "code" in error ? error.code : "";
  return new RecoveryLogFault(
    code === "ENOSPC" || code === "EDQUOT" ? "log-full" : "log-unavailable",
    path,
    error,
  );
}

/** Linux names a file system by the magic number in statfs(2). SQLite's locks
 * and its shared memory do not hold between the machines that share one. FUSE
 * may be one, and does not say. */
const networkFileSystems: ReadonlySet<number> = new Set([
  0x6969, // NFS
  0xff534d42, // CIFS
  0xfe534d42, // SMB2
  0x517b, // SMB
  0x65735546, // FUSE
  0x01021997, // 9P
  0x00c36400, // Ceph
  0x5346414f, // AFS
  0x01161970, // GFS2
  0x7461636f, // OCFS2
  0x0bd00bd0, // Lustre
]);

export const onNetwork = (type: number) => networkFileSystems.has(type >>> 0);

/** Whether two paths hold files on one local file system. A copy there shares
 * the disk that a snapshot or a loss takes. */
export function sameFileSystem(path: string, other: string): boolean {
  const left = look(path);
  const right = look(other);
  return Boolean(left && right && left.dev === right.dev);
}

function look(path: string) {
  return statSync(path, { bigint: true, throwIfNoEntry: false });
}

/** Which file it is. A copy gets another inode, or a later creation time. */
export function identity(path: string): string {
  const file = look(path);
  return file ? `${file.ino}:${file.birthtimeNs}` : "none";
}

/** The file and its last change. No copy over the file can set this back. */
export function stamp(path: string): string {
  const file = look(path);
  return file
    ? `${file.ino}:${file.birthtimeNs}:${file.ctimeNs}:${file.size}`
    : "none";
}

/** The log's one name, or a refusal of a file that the log cannot trust. */
export function locate(given: string): string {
  if (!look(given)) throw new RecoveryLogFault("log-missing", given);
  const path = realpathSync(given);
  const file = look(path);
  if (!file) throw new RecoveryLogFault("log-missing", path);
  if (onNetwork(statfsSync(path).type))
    throw new RecoveryLogFault("log-on-network", path);
  if (!file.isFile()) throw new RecoveryLogFault("log-invalid", path);
  const account = BigInt(process.geteuid?.() ?? -1);
  if (file.uid !== account || file.mode & 0o077n)
    throw new RecoveryLogFault("log-insecure", path);
  // Whoever can write here can replace the note and the write-ahead log.
  const directory = dirname(path);
  const { uid, mode } = statSync(directory, { bigint: true });
  if ((uid !== account && uid !== 0n) || mode & 0o022n)
    throw new RecoveryLogFault("log-insecure", directory);
  return path;
}

export function syncDirectory(of: string) {
  const directory = openSync(dirname(of), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

/** Make a log's last entries durable before anything relies on them. An earlier
 * process may have ended after a flush that failed. What it wrote last can then
 * be read and is on no disk, and a power cut would take it with every entry
 * behind it. The caller holds the write lock. */
export function rewriteWal(path: string) {
  try {
    rewriteFlushed(`${path}-wal`);
  } catch (error) {
    throw faultOf(error, path);
  }
}

/** The same for a log that a Hub may serve from. */
export function settleWal(path: string) {
  try {
    settleFlushed(`${path}-wal`);
  } catch (error) {
    throw faultOf(error, path);
  }
}

export const noteFile = (path: string) => `${path}-note`;

function writeNote(path: string, text: string) {
  const next = `${noteFile(path)}.next`;
  const file = openSync(next, "w", 0o600);
  try {
    writeSync(file, `${text}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(next, noteFile(path));
  syncDirectory(path);
}

function readNote(path: string): string | undefined {
  try {
    return readFileSync(noteFile(path), "utf8").trim();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

/** How many changes the main file held before a change that was announced and
 * has not ended. */
export function announcedChange(
  path: string,
  note = readNote(path),
): number | undefined {
  const settled = /^changing (\d+)$/.exec(note ?? "")?.[1];
  return settled === undefined ? undefined : Number(settled);
}

/** Announce a change of the main file, which holds `settled` changes by itself
 * until then. A process that dies during the change leaves this note. Then a
 * file that holds fewer is an older copy. A note that such a process left stays:
 * no disk may have what it wrote, so a power cut can take the file back to the
 * count in that note. The name of the note may be on no disk either. */
export function noteChanging(path: string, settled: number) {
  if (announcedChange(path) === undefined)
    writeNote(path, `changing ${settled}`);
  else syncDirectory(path);
}

/** Record the main file after its change. SQLite has synced it by then, with
 * its times, so a power cut cannot leave a note that is newer than the file. */
export const noteChanged = (path: string) =>
  writeNote(path, `changed ${stamp(path)}`);

/** Whether the main file is as the Hub left it. The caller holds the write
 * lock, under which every change of the main file is made and noted. */
export function matchesNote(
  path: string,
  settledChanges: (path: string) => number | undefined,
): boolean {
  const note = readNote(path);
  const announced = announcedChange(path, note);
  if (announced === undefined) return note === `changed ${stamp(path)}`;
  const settled = settledChanges(path);
  return settled === undefined || settled >= announced;
}
