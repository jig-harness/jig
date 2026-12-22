/** Remove expired, unheld review sessions and registrations with no session directory. */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { run } from "../../../../../plugin/shared/proc.ts";
import { reviewSessionProof } from "../../gc/kinds/review-base.ts";
import {
  holdersIn,
  scanCwds,
  type AsyncProbeRun,
  type CwdAnswer,
} from "../../shared/process-cwd.ts";
import {
  isReviewBasePath,
  isSessionDirectory,
  readReviewSession,
  REVIEW_SESSION_PREFIX,
  samePath,
  type ReviewSession,
} from "../../shared/review-session.ts";

const PROBE_TIMEOUT_MS = 30_000;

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
    await git(root, "worktree", "remove", "--force", baseTree);
  } catch (error) {
    // A setup may fail before Git registers the worktree. Only clear the
    // session files once Git confirms the registration is absent.
    const registered = await registeredWorktrees(git, root);
    if (registered.some((path) => samePath(path, baseTree))) throw error;
  }
  rmSync(directory, { recursive: true, force: true });
}

function heldIn(
  scan: Awaited<ReturnType<typeof scanCwds>>,
  directory: string,
): boolean {
  const answer: CwdAnswer = holdersIn(scan, directory);
  if ("unknown" in answer) {
    swallow(
      new Error(answer.unknown),
      "a review session's holders could not be read",
    );
    return true;
  }
  return answer.pids.length > 0;
}

async function holderScan(
  env: Record<string, string>,
): Promise<Awaited<ReturnType<typeof scanCwds>>> {
  const probe: AsyncProbeRun = async (argv, cwd, timeoutSec) => {
    const result = await run(argv, {
      ...(cwd === undefined ? {} : { cwd }),
      timeoutSec: timeoutSec ?? PROBE_TIMEOUT_MS / 1000,
      env,
    });
    return {
      status: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
  return scanCwds(probe, { deadlineMs: PROBE_TIMEOUT_MS });
}

function sessionsIn(root: string): ReviewSession[] {
  const found: ReviewSession[] = [];
  for (const directory of sessionDirectories()) {
    if (!isSessionDirectory(directory)) continue;
    const session = readReviewSession(directory);
    if (session !== null && samePath(session.root, root)) found.push(session);
  }
  return found;
}

export async function sweepStaleSessions(
  git: ReviewGit,
  root: string,
  env: Record<string, string>,
): Promise<void> {
  const sessions = sessionsIn(root);
  if (sessions.length > 0) {
    const scan = await holderScan(env);
    for (const session of sessions) {
      if (heldIn(scan, session.directory)) continue;
      const proof = await reviewSessionProof(session, env);
      if (proof.state === "dead")
        await removeReviewSession(
          git,
          root,
          session.directory,
          session.baseTree,
        );
      else if (proof.state === "unverified")
        swallow(
          new Error(proof.reason),
          "a review session could not be checked",
        );
    }
  }

  for (const worktree of await registeredWorktrees(git, root)) {
    if (!isReviewBasePath(worktree)) continue;
    const directory = dirname(worktree);
    // A session with an unreadable or still unwritten session file stays.
    if (!existsSync(directory))
      await removeReviewSession(git, root, directory, worktree);
  }
}
