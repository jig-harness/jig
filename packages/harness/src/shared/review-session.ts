/** The review skill's session directories and the base worktrees they own. */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { isRecord, isString } from "../../../../plugin/shared/guards.ts";
import { SESSION_LEASE_MIN } from "../../../../plugin/shared/liveness.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

/** The prefix of a review session's temporary directory. */
export const REVIEW_SESSION_PREFIX = "jig-review-";

/** The session file's modification time records its most recent lease renewal. */
export function reviewLeaseExpired(renewedMs: number): boolean {
  return currentMs() - renewedMs >= SESSION_LEASE_MIN * 60_000;
}

export interface ReviewSession {
  directory: string;
  baseTree: string;
  files: string;
  root: string;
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

/** Read the session in `directory`, or null when its file is missing or does not name that directory. */
export function readReviewSession(directory: string): ReviewSession | null {
  const file = join(directory, "session.json");
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(value)) return null;
    const { root, baseTree, files } = value;
    if (!isString(root) || !isString(baseTree) || !isString(files)) return null;
    if (!samePath(baseTree, join(directory, "base"))) return null;
    if (!samePath(dirname(resolve(files)), directory)) return null;
    return { directory, baseTree, files, root };
  } catch (error) {
    swallow(error, "a review session file could not be read");
    return null;
  }
}
