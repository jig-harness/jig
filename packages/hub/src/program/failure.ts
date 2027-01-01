import type { Failure, HubStartupFailureCode } from "../server.ts";
import type { LogFaultCode, RecoveryLogFault } from "../recovery-log/sqlite.ts";
import {
  LossyWay,
  mayBeFailedRead,
  NoWholeLog,
  PoorerCopy,
  UnusableCopy,
} from "../recovery-log/sqlite-place.ts";
import {
  type DamagedDatabase,
  ForeignInstance,
} from "../storage/connection.ts";
import type { ShortDisk } from "../storage/copy.ts";
import { DatabaseServing } from "../storage/program.ts";

export type Code =
  | HubStartupFailureCode
  | LogFaultCode
  | "log-foreign"
  | "log-older"
  | "unprovisioned-database"
  | "unfinished-first-start"
  | "storage-unavailable"
  | "foreign-database"
  | "relay-incompatible"
  | "recovery-unavailable"
  | "restore-required"
  | "registry-unavailable"
  | "backup-exists"
  | "hub-busy"
  | "hub-not-stopped"
  | "pause-over"
  | "database-in-use"
  | "hub-unreachable"
  | "insecure-secret-file";

const restoreHint =
  "this database came from a backup or cannot be told from one. Stop the Hub, then run: main.js restore <configuration>";

const unsafeHint =
  "this database and the recovery log disagree, or the log is damaged. When the lines above name a kind of entry, a newer release may have written it: go on with that release. Otherwise stop the Hub, put back a backup of this Hub's database, then run: main.js restore <configuration>";

const rehearsalHint =
  "this release cannot restore this database with this recovery log. The lines above say what stopped it. Nothing was changed. When they name a kind of entry, the release that wrote it has no way back to this one";

const busyHint = "the Hub is busy writing; try again";

const registryHint =
  "the binding of a configured source could not be read from its registry, so nothing was restored and the Hub stays closed. The lines above name each source. Make its registry reachable, replace the token in registryTokenFile, or take the source out of the configuration. That token only has to read: a restore needs no registry-write credential. Then run again: main.js restore <configuration>";

const newHub =
  'Only a synchronous copy, which recoveryCopyPath names, can make the log again: with one, follow the README\'s section "After the recovery log is lost", which uses main.js rebuild-log <configuration>. Without one, no command repairs or replaces the log: set up a new Hub, as the same section says';

/** What happened to a recovery log in a file, and what to do next. */
const logHints: Readonly<Record<LogFaultCode, string>> = {
  "log-missing":
    "there is no recovery log or synchronous copy. For a new Hub, run: main.js provision <configuration>. If this Hub had one, correct recoveryLogPath or recoveryCopyPath or mount its disk, and start again. A lost log cannot be made again",
  "log-exists":
    "another command made this recovery log just now. Run again: main.js provision <configuration>",
  "log-leftovers":
    "this file is left from a recovery log that is gone. If the log was only moved, put its directory back. Otherwise move this file away, and run the command again",
  "log-invalid": `this is not a recovery log, or it is damaged. Correct recoveryLogPath or recoveryCopyPath. If this is the Hub's log, stop. ${newHub}`,
  "log-moved":
    "this recovery log was made at another path and only works there. Name the original in recoveryLogPath, or move its whole directory back",
  "log-replaced": `the recovery log is not as the Hub left it. It was copied back, moved, given another mode or owner, or changed by another program. ${newHub}`,
  "log-insecure": `only the account that runs the Hub may own and open the recovery log or its synchronous copy, and only it or root may write in its directory. Run this as the account that provisioned the log, or correct the directory. If the log's own mode or owner was changed: ${newHub}`,
  "log-on-network":
    "the recovery log or its synchronous copy is on a network or FUSE file system, whose locks cannot be trusted. Name a path on a local disk in recoveryLogPath or recoveryCopyPath, and run: main.js provision <configuration>",
  "log-behind-copy":
    "the recovery log is behind its synchronous copy, so the database and log may have been rolled back together. Stop the Hub and prevent automatic restart. Then move the older recovery log and its -wal, -shm and -note files away, run: main.js rebuild-log <configuration>, then run: main.js restore <configuration> and start again. Never start a Hub from a snapshot of a whole disk or virtual machine",
  "log-busy":
    "another process holds the recovery log. Stop the other Hub or program, and run this again",
  "log-full":
    "the disk of the recovery log or its synchronous copy is full. No acknowledged decision is lost. Free more space than the file that ends in -wal takes, and run this again",
  "log-unavailable":
    "the recovery log or its synchronous copy cannot be read or written. Check the disk, the directory and their permissions, and run this again",
};

const logThereHint =
  "there is a recovery log already, so nothing was changed. If an earlier rebuild-log ended with an error, as on a full disk, this is the log that it made. Then run: main.js provision <configuration>, which brings the synchronous copy up to date, then run: main.js restore <configuration> and start again. If this is an older or refused log, move it and its -wal, -shm and -note files away, and run this again";

const unusableCopyHint =
  "this synchronous copy of the recovery log is damaged or no recovery log, and no damage was found in the log itself. If recoveryCopyPath names the wrong file, correct it. Otherwise do the following, but only if neither the database nor the log was put back from a backup or a snapshot, because only the copy could show what they miss then. Stop the Hub. Move this file and its -wal, -shm and -note files away and keep them. If recoveryCopyPath is a symbolic link, move the link away too. Run main.js provision <configuration> to make a new copy from the log, then start again";

const noWholeLogHint =
  'neither the recovery log nor its synchronous copy was found whole and as the Hub left it. So neither file can be made again from the other, and nothing was changed. If recoveryLogPath or recoveryCopyPath names the wrong file or a file of another Hub, correct it. Otherwise stop the Hub and keep both files with their -wal, -shm and -note files. If the directory of the log that this Hub used last was only moved, or its disk is not mounted, put it back. If that log is lost or damaged, no command makes it again: set up a new Hub, as the README\'s section "After the recovery log is lost" says';

/** The way by hand from the one whole file, and what it can lose. */
const lossyHints: Readonly<Record<LossyWay["source"], string>> = {
  copy: "the synchronous copy is whole, but the recovery log is damaged or does not fit it, and tells of something that the copy lacks. Nothing was changed. If recoveryLogPath or recoveryCopyPath names the wrong file or a file of another Hub, correct it. If the directory of the log that this Hub used last was only moved, or its disk is not mounted, put it back. Otherwise the log can be made again from the copy, but what only the log holds is lost. After a power cut or a crash that is at most the last change, which the Hub never acknowledged. It is more if the Hub ran without the copy for a time, or if the copy was put back from a backup or a snapshot, or lost something itself. Stop the Hub and prevent automatic restart. Move the log and its -wal, -shm and -note files away and keep them. Run main.js rebuild-log <configuration>, then run: main.js restore <configuration> and start again",
  log: "no damage was found in the recovery log, but its synchronous copy is damaged or not as the Hub left it, and tells of something that the log lacks. Nothing was changed. If recoveryLogPath or recoveryCopyPath names the wrong file or a file of another Hub, correct it. Otherwise the copy can be made again from the log, but what only the copy holds is lost. The Hub writes the log first, so that is only damage if the log is as the Hub left it. It is more if the log lost something itself. If the log was put back from a backup or a snapshot, it is every change since. Stop the Hub. Move the copy and its -wal, -shm and -note files away and keep them. If recoveryCopyPath is a symbolic link, move the link away too. Run main.js provision <configuration> to make a new copy from the log, then start again",
};

const poorerCopyHint =
  "this synchronous copy is not as the Hub left it, or lost something that the recovery log still holds. No damage was found in the log itself, and it holds all that this copy tells of. If recoveryCopyPath names the wrong file, correct it. Otherwise make the copy again. Stop the Hub. Move this file and its -wal, -shm and -note files away and keep them. If recoveryCopyPath is a symbolic link, move the link away too. Run main.js provision <configuration> to make a new copy from the log, then start again";

/** What `provision` could not do, and the way out once no Hub runs. */
const unaskedHints = {
  socket: [
    "this administration socket could not be asked whether a Hub still runs",
    "Then start the Hub that served last once more, with its own release and account, and stop it: its start replaces this file. Or let the account that owns the folder, or root, remove this one file",
  ],
  folder: [
    "this folder of the Hub's administration sockets could not be read",
    "The account that runs the Hub must own this folder, with mode 0700, and be able to enter every folder above it. Let its owner or root correct that, or move it away if it is no folder",
  ],
} as const;

/** Comes before a step that gives up a file, where a passing error of the disk
 * could have led to the same refusal. */
const onceMoreHint =
  "one failed read of the disk can look the same as a damaged file, and this run cannot tell which it was. First check the disk, and run this once more. Only if it says the same again, go on with this:";

// Keep the original error for diagnosis. Only closed codes and the server's
// fixed bind description may cross the command boundary.
export class Refusal extends Error {
  readonly code: Code;
  constructor(code: Code, cause?: unknown, detail?: string) {
    super(detail ? `${code}: ${detail}` : code, { cause });
    this.code = code;
  }
  static restore(cause?: unknown) {
    return new Refusal("restore-required", cause, restoreHint);
  }
  static unsafe(cause?: unknown) {
    return new Refusal("recovery-unsafe", cause, unsafeHint);
  }
  static rehearsal(cause: unknown) {
    return new Refusal("recovery-unsafe", cause, rehearsalHint);
  }
  static busy(cause?: unknown, detail = busyHint) {
    return new Refusal("hub-busy", cause, detail);
  }
  static shortDisk(folder: string, cause: ShortDisk) {
    return new Refusal(
      "storage-unavailable",
      cause,
      `${folder}: this disk has too little room, so no backup was written and nothing of it is left. It needs twice the size of the database and 256 MiB. Free that much or name a file on another disk, and run this again`,
    );
  }
  static damaged(path: string, cause: DamagedDatabase) {
    return new Refusal(
      "storage-unavailable",
      cause,
      `${path}: this database is damaged, so no backup was written. Keep the backups you have, stop the Hub, and follow the README's section "After the database is damaged"`,
    );
  }
  static databaseServing(cause: DatabaseServing) {
    return new Refusal(
      "storage-unavailable",
      cause,
      cause.engine === "sqlite"
        ? "a Hub or another program has this database open, so nothing was changed. Stop the Hub, wait until it ends, and run: main.js provision <configuration>"
        : "a Hub is running, or another program holds this database, so nothing was changed. Stop the Hub, wait until it ends, and run: main.js provision <configuration>. If its machine is gone, PostgreSQL ends the session in about 25 seconds (up to 1 minute for a decision, 10 minutes during recovery). If a Hub hangs on a live machine, stop or end it first. This command sees a Hub on another machine only while that Hub holds the session for its decisions, so make sure yourself that none runs there",
    );
  }
  /** `provision` could not ask a socket of the Hub's administration, or not
   * read their folder, so a Hub may run that it does not see. */
  static unaskedHub(path: string, kind: "socket" | "folder", cause: unknown) {
    const [what, wayOut] = unaskedHints[kind];
    return new Refusal(
      "storage-unavailable",
      cause,
      `${path}: ${what} (${problemOf(cause)}), so nothing was changed. It may belong to another account, for example because a Hub once ran as root. First make sure that no Hub runs on this database, under any account. Never remove or change this ${kind} while one could still run. ${wayOut}. Then run: main.js provision <configuration>`,
    );
  }
  static log(fault: RecoveryLogFault, cause: unknown = fault) {
    const { code, path } = fault;
    let hint = logHints[code];
    if (fault instanceof UnusableCopy) hint = unusableCopyHint;
    if (fault instanceof PoorerCopy) hint = poorerCopyHint;
    if (fault instanceof NoWholeLog) hint = noWholeLogHint;
    if (fault instanceof LossyWay) hint = lossyHints[fault.source];
    if (mayBeFailedRead(fault)) hint = `${onceMoreHint} ${hint}`;
    return new Refusal(code, cause, `${path}: ${hint}`);
  }
  /** What `rebuild-log` met. */
  static rebuild(fault: RecoveryLogFault) {
    return fault.code === "log-exists"
      ? new Refusal(fault.code, fault, `${fault.path}: ${logThereHint}`)
      : Refusal.log(fault);
  }
  /** The Hub ends itself with this, so that its service manager starts it. */
  static pauseOver() {
    return new Refusal(
      "pause-over",
      undefined,
      "a write had failed and paused the Hub. The database and the recovery log were checked and a start can go on from them, so the Hub ends now for its service manager to start it again. If none does, start it yourself",
    );
  }
  static lostLog(path: string) {
    return new Refusal(
      "log-missing",
      undefined,
      `${path}: there is no recovery log, and the database holds decisions that a new one would forget. Correct recoveryLogPath or mount its disk. If the log is lost: ${newHub}`,
    );
  }
  static unfinishedStart(path: string, absent: string[], cause: unknown) {
    const mountFirst = absent.length
      ? ` There is no ${absent.join(" and no ")}. If this Hub had a recovery log, first mount its disk or correct its path, and start again.`
      : "";
    return new Refusal(
      "unfinished-first-start",
      cause,
      `${path}: a kill or a power failure ended the first start of this Hub, and left ${path}-journal.${mountFirst} Move these two files away and keep them. If this Hub has never served, run: main.js provision <configuration>, and start again. If it has, put back a backup of its database and run: main.js restore <configuration>`,
    );
  }
  static foreignLog(path: string) {
    return new Refusal(
      "log-foreign",
      undefined,
      `${path}: this recovery log belongs to another Hub. Correct recoveryLogPath or instanceId`,
    );
  }
  static olderLog(path: string) {
    return new Refusal(
      "log-older",
      undefined,
      `${path}: this recovery log is older than the database, so it misses decisions, and restore would refuse it too. Correct recoveryLogPath. If this is the Hub's log: ${newHub}`,
    );
  }
  static registry() {
    return new Refusal("registry-unavailable", undefined, registryHint);
  }
  static listener(failure: Failure<HubStartupFailureCode>) {
    // bind() constructs this reason solely from a HubListener. Never
    // print a driver's cause or the reason of a different failure.
    return new Refusal(
      failure.code,
      failure,
      failure.code === "listener-bind-failed" ? failure.reason : undefined,
    );
  }
}

/** The innermost code of a failure. A code is one closed word, while a message
 * may name a path or hold data, so no message is read. */
export function problemOf(failure: unknown): string {
  let problem = "an unknown problem";
  let at = failure;
  for (let depth = 0; depth < 8 && typeof at === "object" && at; depth++) {
    if (
      "code" in at &&
      typeof at.code === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(at.code)
    )
      problem = at.code;
    at = "cause" in at ? at.cause : undefined;
  }
  return problem;
}

/** Say in which step of a start the storage failed, and with what. Every other
 * failure stays as it is. */
export function atStep(step: string, error: unknown): unknown {
  const failure = primary(error);
  if (
    !(failure instanceof Refusal) ||
    failure.message !== "storage-unavailable"
  )
    return error;
  const problem = problemOf(failure.cause);
  const locked = /^SQLITE_(BUSY|LOCKED)/.test(problem)
    ? ". Another program kept the database locked. End it, then start the Hub again"
    : "";
  return new Refusal(
    "storage-unavailable",
    error,
    `${step} failed with ${problem}${locked}`,
  );
}

function refused(code: Code, cause: unknown): Refusal {
  if (cause instanceof Refusal) return cause;
  if (cause instanceof DatabaseServing) return Refusal.databaseServing(cause);
  return new Refusal(
    cause instanceof ForeignInstance ? "foreign-database" : code,
    cause,
  );
}

export function checked<T>(code: Code, action: () => T): T {
  try {
    return action();
  } catch (cause) {
    throw refused(code, cause);
  }
}

export async function checkedAsync<T>(
  code: Code,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    throw refused(code, cause);
  }
}

// A failing disposer wraps the primary exception in a SuppressedError.
export function primary(error: unknown): unknown {
  while (error instanceof SuppressedError) error = error.suppressed;
  return error;
}

export function diagnostic(error: unknown) {
  const failure = primary(error);
  return failure instanceof Refusal ? failure.message : "internal-defect";
}
