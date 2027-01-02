// Scope: the lock that one install, upgrade, way back or repair holds on this
// machine. It is the kernel's lock on a file, so it ends with the process that
// holds it, however that ends: after a power cut nothing is left to remove, and
// another process that got the same number holds nothing. What the file says
// means nothing: whoever holds it has an empty one. The file itself
// stays, empty, and nothing in the process that holds it may open it again:
// closing any descriptor of a file ends the process's locks on it. A link in
// its place, or a file of another user, is refused: it would be written to.
//
// A second lock of the same kind keeps dispatchers from starting. Each takes it
// while it takes its own lock and says where its state is, and a switch to
// another dispatcher takes it while it looks for them.
import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { pause } from "../time.ts";

/** How often a busy lock is tried again. */
const AGAIN_MS = 100;
/** How long SQLite itself tries. Two that ask at the same moment each hold its shared lock for an instant: one of them then lets go and the other gets the lock, where without this both would be refused. */
const SETTLE_MS = 250;

/** The file the lock is on. */
export const installLockFile = (dir: string): string =>
  join(dir, "install.lock");

/** The file a starting dispatcher holds too (packages/dispatcher/src/host/release-in-force.ts). */
export const startLockFile = (dir: string): string => join(dir, "start.lock");

/** Which file stands at `path`, without opening it. */
const fileAt = (path: string): number | undefined =>
  lstatSync(path, { throwIfNoEntry: false })?.ino;

/** What stands at the lock's path and is not a file that `jig` made there. */
class NotOurs extends Error {}

/** Throws unless `file` is one that `jig` made: this account's, and by this name only. */
function checkOwn(file: Stats): void {
  if (!file.isFile() || file.nlink > 1)
    throw new NotOurs("is not a file of its own");
  const own = process.getuid?.();
  if (own !== undefined && file.uid !== own)
    throw new NotOurs("belongs to another user");
}

/** Makes the lock's file when it is missing, or empties it, and says which file it is. Nothing outside the folder is ever touched through its name. */
function ownFile(path: string, isEmptied: boolean): number {
  const fd = openSync(
    path,
    constants.O_RDWR |
      constants.O_CREAT |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
    0o600,
  );
  try {
    const file = fstatSync(fd);
    checkOwn(file);
    if (process.platform !== "win32" && (file.mode & 0o177) !== 0)
      fchmodSync(fd, 0o600);
    if (isEmptied) ftruncateSync(fd);
    return file.ino;
  } finally {
    closeSync(fd);
  }
}

/** The lock, or undefined while another process holds it. */
function tryHold(path: string, isEmptied = false): Disposable | undefined {
  // Made here, because SQLite would make it readable to others and follow a link.
  const file = ownFile(path, isEmptied);
  const held = new Database(path);
  try {
    held.run(`PRAGMA busy_timeout = ${SETTLE_MS}`);
    // Nothing is ever written, so no second file has to say how to undo it.
    held.run("PRAGMA journal_mode = MEMORY");
    held.run("BEGIN EXCLUSIVE");
    // An uninstall removes the file while it holds it. Whoever waited for that
    // one would hold a file nobody else can find.
    if (fileAt(path) !== file) {
      held.close();
      return undefined;
    }
  } catch (error) {
    held.close();
    if (errorName(error) === "SQLITE_BUSY") return undefined;
    // Nobody holds a file with another content, so it is emptied and tried again.
    if (errorName(error) !== "SQLITE_NOTADB") throw error;
    return tryHold(path, true);
  }
  return { [Symbol.dispose]: () => held.close() };
}

/** Why the lock on `path` cannot be taken. */
function whyNot(path: string, error: unknown): string {
  const problem =
    error instanceof NotOurs
      ? error.message
      : errorName(error) === "ELOOP"
        ? "is a symbolic link"
        : undefined;
  return problem === undefined
    ? `the lock ${path} cannot be taken (${errorName(error)})`
    : `the lock ${path} ${problem}, so it is left alone; remove it and try again`;
}

/** Takes the lock on `path`, waiting at most `waitMs` for the process that holds it; `busy` is said when it does not end. */
async function hold(
  path: string,
  waitMs: number,
  busy: string,
): Promise<Outcome<Disposable>> {
  const until = performance.now() + waitMs;
  try {
    for (;;) {
      const held = tryHold(path);
      if (held !== undefined) return ok(held);
      if (performance.now() >= until)
        return refuse("dependency-unavailable", busy);
      await pause(AGAIN_MS);
    }
  } catch (error) {
    return refuse("dependency-unavailable", whyNot(path, error));
  }
}

/** Takes the install lock of the harness folder `dir`, waiting at most `waitMs`. */
export const holdInstallLock = (
  dir: string,
  waitMs = 0,
): Promise<Outcome<Disposable>> =>
  hold(
    installLockFile(dir),
    waitMs,
    "another install, upgrade or way back is running on this machine; try again when it has ended",
  );

/** A dispatcher holds it for a moment. */
const STARTING_MS = 30_000;

/** Makes the start lock's file with the installation, so that a switch that is refused later leaves no new file. */
export function makeStartLock(dir: string): void {
  ownFile(startLockFile(dir), false);
}

/** Keeps every dispatcher of the harness folder `dir` from starting. */
export const holdStarts = (dir: string): Promise<Outcome<Disposable>> =>
  hold(
    startLockFile(dir),
    STARTING_MS,
    "a dispatcher is starting on this machine and does not come to an end; stop it, then try again",
  );
