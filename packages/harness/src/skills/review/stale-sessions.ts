/**
 * Remove base worktrees and session directories earlier review sessions left
 * when no cleanup ran: the session's agent ended, or the run was interrupted
 * before cleanup.
 *
 * A session is this clone's when its session file names this root and the
 * base worktree beside it. A session with a live process working in its
 * directory, or whose holders cannot be read, stays. A registration whose
 * session directory is already gone is removed from Git as well, so a clone's
 * worktree list holds no abandoned review base tree.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { run, type RunResult } from "../../../../../plugin/shared/proc.ts";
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

/** How long the holder scan and one Git call may take. */
const PROBE_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_SEC = 60;

interface SessionCandidate {
  session: ReviewSession;
  /** Whether the session directory is present for the holder scan. */
  present: boolean;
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

function gitWith(env: Record<string, string>) {
  return (root: string, args: string[]): Promise<RunResult> =>
    run(["git", ...args], {
      cwd: root,
      timeoutSec: GIT_TIMEOUT_SEC,
      env,
    });
}

type GitCall = ReturnType<typeof gitWith>;

async function registeredWorktrees(
  git: GitCall,
  root: string,
): Promise<string[]> {
  const result = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  if (result.code !== 0) {
    swallow(new Error(result.stderr), "the worktree list could not be read");
    return [];
  }
  const paths: string[] = [];
  for (const block of result.stdout.split("\0\0").filter(Boolean)) {
    const field = block
      .split("\0")
      .find((entry) => entry.startsWith("worktree "));
    if (field !== undefined)
      paths.push(normalize(field.slice("worktree ".length)));
  }
  return paths;
}

async function removeSession(
  git: GitCall,
  root: string,
  session: ReviewSession,
): Promise<void> {
  const removed = await git(root, [
    "worktree",
    "remove",
    "--force",
    session.baseTree,
  ]);
  if (removed.code !== 0) {
    // An unregistered base tree, or a removal Git refused: clear the disk
    // and prune any registration left without its directory.
    rmSync(session.baseTree, { recursive: true, force: true });
    await git(root, ["worktree", "prune"]);
  }
  rmSync(session.directory, { recursive: true, force: true });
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

async function candidates(
  git: GitCall,
  root: string,
): Promise<SessionCandidate[]> {
  const found: SessionCandidate[] = [];
  const seen = new Set<string>();
  for (const directory of sessionDirectories()) {
    if (!isSessionDirectory(directory)) continue;
    const session = readReviewSession(directory);
    if (session === null || !samePath(session.root, root)) continue;
    seen.add(resolve(session.directory));
    found.push({ session, present: true });
  }
  for (const worktree of await registeredWorktrees(git, root)) {
    if (!isReviewBasePath(worktree)) continue;
    const directory = dirname(worktree);
    if (seen.has(resolve(directory))) continue;
    // A session directory that still exists has no readable session file
    // yet (a setup in progress) or is unreadable: leave it.
    if (existsSync(directory)) continue;
    found.push({
      session: { directory, baseTree: worktree, files: "", root },
      present: false,
    });
  }
  return found;
}

/**
 * Remove this clone's earlier review sessions that no process uses, and
 * registrations of review base trees whose session directory is gone.
 */
export async function sweepStaleSessions(
  root: string,
  env: Record<string, string>,
): Promise<void> {
  const git = gitWith(env);
  const left = await candidates(git, root);
  if (left.length === 0) return;
  const scan = await holderScan(env);
  for (const { session, present } of left) {
    if (present && heldIn(scan, session.directory)) continue;
    await removeSession(git, root, session);
  }
}
