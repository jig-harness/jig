/** The review skill's session directories and the base worktrees they own. */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { withFileLock } from "../../../../plugin/shared/file-lock.ts";
import { isRecord, isString } from "../../../../plugin/shared/guards.ts";
import {
  decodeIdentity,
  encodeIdentity,
  isAliveSync,
  ownIdentity,
  SESSION_LEASE_MIN,
} from "../../../../plugin/shared/liveness.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

/** The prefix of a review session's temporary directory. */
export const REVIEW_SESSION_PREFIX = "jig-review-";

/** What a review command works from; written when setup completes. */
export const SESSION_FILE = "session.json";

const COMMAND_PREFIX = "command-";

/** Register an admitted command under the session fence and take ownership of its open session file. */
export function holdReviewSession(
  directory: string,
  descriptor: number,
): () => void {
  const id = randomUUID();
  const staged = join(directory, `pending-${id}`);
  const record = join(directory, `${COMMAND_PREFIX}${id}`);
  try {
    writeFileSync(staged, encodeIdentity(ownIdentity()), { flag: "wx" });
    renameSync(staged, record);
  } finally {
    rmSync(staged, { force: true });
  }
  return () => {
    closeSync(descriptor);
    rmSync(record, { force: true });
  };
}

/** Check command registrations under the same fence that admits new commands. */
export function reviewSessionBusy(directory: string): boolean {
  for (const name of readdirSync(directory)) {
    if (!name.startsWith(COMMAND_PREFIX)) continue;
    let record: string;
    try {
      record = readFileSync(join(directory, name), "utf8");
    } catch (error) {
      // The command can finish and remove its registration during the check.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const identity = decodeIdentity(record);
    if (identity === null) return true;
    const status = isAliveSync(identity);
    if (!status.ok || status.value.state !== "dead") return true;
  }
  return false;
}

/** Names the clone a session belongs to; written before Git registers its base worktree. */
const OWNER_FILE = "owner.json";

/** The session file's modification time records its most recent lease renewal. */
export function reviewLeaseExpired(renewedMs: number): boolean {
  return currentMs() - renewedMs >= SESSION_LEASE_MIN * 60_000;
}

/** The lock reason Git records while a setup is still registering its base worktree. */
export const SETUP_WORKTREE_LOCK = "initializing";

/** Whether a worktree lock is the setup's own initialization evidence, not a person's lock. */
function isSetupWorktreeLock(reason: string, directory: string): boolean {
  return (
    reason === SETUP_WORKTREE_LOCK &&
    existsSync(join(directory, OWNER_FILE)) &&
    !existsSync(join(directory, SESSION_FILE))
  );
}

/** Why a locked base worktree must be kept, or null when its lock is the setup's own. */
export function personLockReason(
  reason: string | null,
  directory: string,
): string | null {
  if (reason === null || isSetupWorktreeLock(reason, directory)) return null;
  return reason === ""
    ? "the base worktree is locked"
    : `the base worktree is locked: ${reason}`;
}

/** How long a non-blocking fence still waits, so a dead holder's lock is reclaimed. */
const FENCE_RECLAIM_MS = 1000;

/**
 * Run `body` while no collection may remove the session in `directory`, and
 * no other review command may open it: a collector holds this fence across
 * its proof and removal, a command across its lease check and renewal, so
 * neither acts on a reading the other has already invalidated. Waits at least
 * long enough to reclaim a lock whose holder has ended, and returns null when
 * a live holder keeps it past `waitMs`.
 */
export async function withReviewSessionFence<T>(
  directory: string,
  body: () => T | Promise<T>,
  waitMs = 0,
): Promise<{ value: T } | null> {
  const key = canonicalPath(directory);
  return withFileLock(key, async () => body(), {
    root: dirname(key),
    name: "jig-review-fence",
    waitMs: Math.max(waitMs, FENCE_RECLAIM_MS),
  });
}

export interface ReviewSession {
  directory: string;
  baseTree: string;
  /** The clone's common Git directory, shared by all its checkouts; null when no owner file names it. */
  clone: string | null;
}

/** A worktree Git lists, and its lock reason when locked. The reason may be empty. */
export interface RegisteredWorktree {
  path: string;
  lock: string | null;
}

/** Read the paths and lock reasons from `git worktree list --porcelain -z`. */
export function parseReviewWorktrees(listing: string): RegisteredWorktree[] {
  const entries: RegisteredWorktree[] = [];
  for (const block of listing.split("\0\0").filter(Boolean)) {
    const fields = block.split("\0");
    const field = fields.find((entry) => entry.startsWith("worktree "));
    if (field === undefined) continue;
    const lock = fields.find(
      (entry) => entry === "locked" || entry.startsWith("locked "),
    );
    entries.push({
      path: normalize(field.slice("worktree ".length)),
      lock: lock === undefined ? null : lock.slice("locked".length).trim(),
    });
  }
  return entries;
}

/** The common Git directory in what `git rev-parse --git-common-dir` printed in `root`. */
export function commonDirectory(root: string, printed: string): string {
  return canonicalPath(resolve(root, printed.replace(/\r?\n$/, "")));
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function samePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}

/** Whether `directory` is a real directory, not a link or another entry kind. */
export function isSessionDirectory(directory: string): boolean {
  try {
    return lstatSync(directory).isDirectory();
  } catch (error) {
    swallow(error, "a review session directory could not be read");
    return false;
  }
}

export interface SessionFiles {
  directory: string;
  baseTree: string;
  files: string;
  diff: string;
  fullDiff: string;
  omitted: string;
  emptyConfig: string;
}

/** Create the private files and paths a review will use. */
export function createSessionFiles(root: string): SessionFiles {
  const directory = mkdtempSync(join(tmpdir(), REVIEW_SESSION_PREFIX));
  const files = {
    directory,
    baseTree: join(directory, basename(directory)),
    files: join(directory, "effective-files.nul"),
    diff: join(directory, "effective.diff"),
    fullDiff: join(directory, "full.diff"),
    omitted: join(directory, "effective-omitted.txt"),
    emptyConfig: join(directory, "empty-bunfig.toml"),
  };
  writeFileSync(files.emptyConfig, "");
  writeFileSync(
    join(directory, "enter-reviewed.ts"),
    `process.chdir(${JSON.stringify(root)});\n`,
  );
  return files;
}

/** Whether `path` is a current or legacy review base worktree path. */
export function isReviewBasePath(path: string): boolean {
  const directory = basename(dirname(path));
  const name = basename(path);
  if (!directory.startsWith(REVIEW_SESSION_PREFIX)) return false;
  return name === directory || name === "base";
}

function readRecord(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(value) ? value : null;
  } catch (error) {
    swallow(error, "a review session file could not be read");
    return null;
  }
}

/**
 * Record on disk that `directory` is a review session of `clone`, before Git
 * registers its base worktree. The returned descriptor stays open during
 * setup, so a holder scan can see a setup that outlasts the lease.
 */
export function publishReviewOwner(files: SessionFiles, clone: string): number {
  const descriptor = openSync(join(files.directory, OWNER_FILE), "wx");
  try {
    const owner = { clone, baseTree: files.baseTree };
    writeFileSync(descriptor, `${JSON.stringify(owner)}\n`);
    fsyncSync(descriptor);
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

/**
 * Read which clone owns the review session in `directory`, or null when no
 * file there proves that it is one. A session without an owner file is
 * proved by its session file, which does not name the clone.
 */
export function readReviewSession(directory: string): ReviewSession | null {
  const ownerFile = join(directory, OWNER_FILE);
  const owned = existsSync(ownerFile);
  const value = readRecord(owned ? ownerFile : join(directory, SESSION_FILE));
  if (value === null || !isString(value.baseTree)) return null;
  const baseTree = join(directory, basename(value.baseTree));
  if (!isReviewBasePath(baseTree) || !samePath(value.baseTree, baseTree))
    return null;
  if (!owned) return { directory, baseTree, clone: null };
  return isString(value.clone)
    ? { directory, baseTree, clone: value.clone }
    : null;
}

/** When the session's lease was last renewed; its owner file counts until setup writes the session file. */
export function reviewLeaseRenewedMs(directory: string): number {
  const session = statSync(join(directory, SESSION_FILE), {
    throwIfNoEntry: false,
  });
  return (session ?? statSync(join(directory, OWNER_FILE))).mtimeMs;
}
