/**
 * Where a follow-up reads the branch it settles a merge into: the files a
 * revision holds, through git, and which branch that is for a pull request
 * whose base is not the integration branch.
 */
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import {
  git,
  gitIdentityEnv,
} from "../../../../../../plugin/shared/drive/proc.ts";
import type { ShowFile } from "../../../shared/followup/settings.ts";
import {
  pullPolicyBranch,
  repoTarget,
} from "../../../shared/drive/default-branch.ts";

/** How long a local git read may take. */
const GIT_TIMEOUT_SEC = 60;
/** How long the fetch of the branch a merge is settled into may take. */
const FETCH_TIMEOUT_SEC = 300;

const gitIn =
  (dir: string, timeoutSec = GIT_TIMEOUT_SEC) =>
  (args: string[]) =>
    git(args, { cwd: dir, timeoutSec, env: gitIdentityEnv() });

/** A file as a revision holds it, through git. */
export function showFile(dir: string): ShowFile {
  const g = gitIn(dir);
  return async (ref, path) => {
    const commit = await g(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    if (commit.code !== 0) return undefined;
    const exists = await g(["cat-file", "-e", `${ref}:${path}`]);
    if (exists.code !== 0) return null;
    const shown = await g(["show", `${ref}:${path}`]);
    return shown.code === 0 ? shown.stdout : undefined;
  };
}

/**
 * The branch a follow-up settles a merge into and reads its settings from:
 * the pull request's base when it differs from the integration branch
 * `chosen` and the forge names that base as the pull request's policy
 * branch (`pullPolicyBranch`: it takes changes through pull requests
 * only); `chosen` otherwise, whose base check then decides. `policy` is
 * asked only when the base differs; a failed read fails the whole, so the
 * follow-up never settles under a branch it could not check.
 */
export async function settlingBranch(
  base: string,
  chosen: string,
  policy: () => Promise<Outcome<{ branch: string }, "unreadable">>,
): Promise<Outcome<string, "unreadable">> {
  if (base === chosen) return ok(chosen);
  const read = await policy();
  if (!read.ok) return read;
  return ok(read.value.branch === base ? base : chosen);
}

/**
 * `settlingBranch` for pull request `pr` of the clone at `dir`, asking the
 * forge; a base it takes is first fetched to the remote's tip, so its
 * settings are read from the branch as it is, never a stale or missing
 * copy, and a failed fetch fails the whole.
 */
export async function settlingBase(
  dir: string,
  remote: string,
  pr: number,
  base: string,
  chosen: string,
): Promise<Outcome<string, "unreadable">> {
  const branch = await settlingBranch(base, chosen, async () => {
    const repo = await repoTarget(dir);
    return repo.ok ? pullPolicyBranch(repo.value, pr) : repo;
  });
  if (!branch.ok || branch.value === chosen) return branch;
  const fetched = await gitIn(
    dir,
    FETCH_TIMEOUT_SEC,
  )([
    "fetch",
    "--quiet",
    remote,
    `+refs/heads/${base}:refs/remotes/${remote}/${base}`,
  ]);
  return fetched.code === 0
    ? branch
    : failed(
        "unreadable",
        `${remote}/${base} could not be fetched, so PR #${pr}'s follow-up settings cannot be read: ${fetched.stderr.trim()}`,
      );
}
