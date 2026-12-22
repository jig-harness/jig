/** Remove expired, unheld review sessions and registrations with no session directory. */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { reviewSessionProof } from "../../gc/kinds/review-base.ts";
import {
  isReviewBasePath,
  isSessionDirectory,
  personLockReason,
  readReviewSession,
  REVIEW_SESSION_PREFIX,
  samePath,
  SETUP_WORKTREE_LOCK,
  withReviewSessionFence,
  type ReviewSession,
} from "../../shared/review-session.ts";

type ReviewGit = (root: string, ...args: string[]) => Promise<string>;

/** A worktree Git lists, and the lock reason when it is locked. */
interface RegisteredWorktree {
  path: string;
  /** null when Git lists no lock; otherwise its reason, which may be empty. */
  lock: string | null;
}

/** What a removal did, and why a locked base worktree was left standing. */
export interface ReviewSessionRemoval {
  removed: boolean;
  reason: string;
}

function sessionDirectories(): string[] {
  try {
    const base = tmpdir();
    return readdirSync(base, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && entry.name.startsWith(REVIEW_SESSION_PREFIX),
      )
      .map((entry) => join(base, entry.name));
  } catch (error) {
    swallow(error, "the temporary directory could not be read");
    return [];
  }
}

async function registeredWorktrees(
  git: ReviewGit,
  root: string,
): Promise<RegisteredWorktree[]> {
  const listing = await git(root, "worktree", "list", "--porcelain", "-z");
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

/**
 * Remove the exact Git registration before deleting any remaining session
 * files. A lock a person set stays: only the setup's own initialization lock
 * is overridden, which is what the second `--force` addresses.
 */
export async function removeReviewSession(
  git: ReviewGit,
  root: string,
  directory: string,
  baseTree: string,
): Promise<ReviewSessionRemoval> {
  const registered = (await registeredWorktrees(git, root)).find((entry) =>
    samePath(entry.path, baseTree),
  );
  const locked = personLockReason(registered?.lock ?? null);
  if (locked !== null) return { removed: false, reason: locked };

  try {
    const forces =
      registered?.lock === SETUP_WORKTREE_LOCK
        ? ["--force", "--force"]
        : ["--force"];
    await git(root, "worktree", "remove", ...forces, baseTree);
  } catch (error) {
    // A setup may fail before Git registers the worktree. Only clear the
    // session files once Git confirms the registration is absent.
    const listed = await registeredWorktrees(git, root);
    if (listed.some((entry) => samePath(entry.path, baseTree))) throw error;
  }
  rmSync(directory, { recursive: true, force: true });
  return {
    removed: true,
    reason:
      "removed the review session's base worktree and its session directory",
  };
}

/** The review sessions of `clone`; one that names no clone counts when the clone registers its base worktree. */
function sessionsOf(
  clone: string,
  registered: readonly string[],
): ReviewSession[] {
  const found: ReviewSession[] = [];
  for (const directory of sessionDirectories()) {
    if (!isSessionDirectory(directory)) continue;
    const session = readReviewSession(directory);
    if (session === null) continue;
    const owned =
      session.clone === null
        ? registered.some((path) => samePath(path, session.baseTree))
        : samePath(session.clone, clone);
    if (owned) found.push(session);
  }
  return found;
}

/**
 * Remove a session only while no review command holds it, reading its proof
 * again under that fence, so a command that renews the lease cannot be
 * overtaken by a removal decided before the renewal.
 */
async function collectSession(
  git: ReviewGit,
  root: string,
  session: ReviewSession,
  lock: string | null,
): Promise<void> {
  const fenced = await withReviewSessionFence(session.directory, () =>
    reviewSessionProof(session, lock).then((proof) =>
      proof.state === "dead"
        ? removeReviewSession(git, root, session.directory, session.baseTree)
        : { removed: false, reason: proof.reason },
    ),
  );
  // A command holding the fence is a live session; its own renewal keeps it.
  if (fenced !== null && !fenced.value.removed)
    swallow(new Error(fenced.value.reason), "a review session was kept");
}

/** Sweep the sessions of `clone`, whichever of its checkouts set them up; `root` is the checkout Git runs in. */
export async function sweepStaleSessions(
  git: ReviewGit,
  root: string,
  clone: string,
): Promise<void> {
  const registered = await registeredWorktrees(git, root);
  const lockFor = (path: string) =>
    registered.find((entry) => samePath(entry.path, path))?.lock ?? null;
  for (const session of sessionsOf(
    clone,
    registered.map((entry) => entry.path),
  )) {
    await collectSession(git, root, session, lockFor(session.baseTree));
  }

  for (const worktree of await registeredWorktrees(git, root)) {
    if (!isReviewBasePath(worktree.path)) continue;
    const directory = dirname(worktree.path);
    // A session whose files do not prove its owner stays.
    if (existsSync(directory)) continue;
    const removal = await removeReviewSession(
      git,
      root,
      directory,
      worktree.path,
    );
    if (!removal.removed)
      swallow(new Error(removal.reason), "a review registration was kept");
  }
}
