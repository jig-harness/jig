/** Remove expired, unheld review sessions and registrations with no session directory. */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { reviewSessionProof } from "../../gc/kinds/review-base.ts";
import {
  isReviewBasePath,
  isSessionDirectory,
  readReviewSession,
  REVIEW_SESSION_PREFIX,
  samePath,
  type ReviewSession,
} from "../../shared/review-session.ts";

type ReviewGit = (root: string, ...args: string[]) => Promise<string>;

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
): Promise<string[]> {
  const listing = await git(root, "worktree", "list", "--porcelain", "-z");
  const paths: string[] = [];
  for (const block of listing.split("\0\0").filter(Boolean)) {
    const field = block
      .split("\0")
      .find((entry) => entry.startsWith("worktree "));
    if (field !== undefined)
      paths.push(normalize(field.slice("worktree ".length)));
  }
  return paths;
}

/** Remove the exact Git registration before deleting any remaining session files. */
export async function removeReviewSession(
  git: ReviewGit,
  root: string,
  directory: string,
  baseTree: string,
): Promise<void> {
  try {
    // The second --force removes a worktree still locked by an interrupted add.
    await git(root, "worktree", "remove", "--force", "--force", baseTree);
  } catch (error) {
    // A setup may fail before Git registers the worktree. Only clear the
    // session files once Git confirms the registration is absent.
    const registered = await registeredWorktrees(git, root);
    if (registered.some((path) => samePath(path, baseTree))) throw error;
  }
  rmSync(directory, { recursive: true, force: true });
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

/** Sweep the sessions of `clone`, whichever of its checkouts set them up; `root` is the checkout Git runs in. */
export async function sweepStaleSessions(
  git: ReviewGit,
  root: string,
  clone: string,
): Promise<void> {
  const registered = await registeredWorktrees(git, root);
  for (const session of sessionsOf(clone, registered)) {
    const proof = await reviewSessionProof(session);
    if (proof.state === "dead")
      await removeReviewSession(git, root, session.directory, session.baseTree);
    else if (proof.state === "unverified")
      swallow(new Error(proof.reason), "a review session could not be checked");
  }

  for (const worktree of await registeredWorktrees(git, root)) {
    if (!isReviewBasePath(worktree)) continue;
    const directory = dirname(worktree);
    // A session whose files do not prove its owner stays.
    if (!existsSync(directory))
      await removeReviewSession(git, root, directory, worktree);
  }
}
