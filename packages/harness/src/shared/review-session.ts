/** The review skill's session directories and the base worktrees they own. */
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { isRecord, isString } from "../../../../plugin/shared/guards.ts";
import { SESSION_LEASE_MIN } from "../../../../plugin/shared/liveness.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

/** The prefix of a review session's temporary directory. */
export const REVIEW_SESSION_PREFIX = "jig-review-";

/** What a review command works from; written when setup completes. */
export const SESSION_FILE = "session.json";

/** Names the clone a session belongs to; written before Git registers its base worktree. */
const OWNER_FILE = "owner.json";

/** The session file's modification time records its most recent lease renewal. */
export function reviewLeaseExpired(renewedMs: number): boolean {
  return currentMs() - renewedMs >= SESSION_LEASE_MIN * 60_000;
}

export interface ReviewSession {
  directory: string;
  baseTree: string;
  /** The clone's common Git directory, shared by all its checkouts; null when no owner file names it. */
  clone: string | null;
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

/** Whether `path` has the location of a review session's base worktree. */
export function isReviewBasePath(path: string): boolean {
  return (
    basename(path) === "base" &&
    basename(dirname(path)).startsWith(REVIEW_SESSION_PREFIX)
  );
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
export function publishReviewOwner(directory: string, clone: string): number {
  const descriptor = openSync(join(directory, OWNER_FILE), "wx");
  try {
    const owner = { clone, baseTree: join(directory, "base") };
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
  const baseTree = join(directory, "base");
  const ownerFile = join(directory, OWNER_FILE);
  const owned = existsSync(ownerFile);
  const value = readRecord(owned ? ownerFile : join(directory, SESSION_FILE));
  if (value === null || !isString(value.baseTree)) return null;
  if (!samePath(value.baseTree, baseTree)) return null;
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
