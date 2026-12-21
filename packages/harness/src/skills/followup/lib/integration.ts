/**
 * Where a follow-up settles a merge and reads its settings: which branches
 * those are, the commit a branch stands at on the remote now, and the files
 * a commit holds, through git.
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
import { oneLine } from "../../../../../../plugin/shared/repo-command.ts";

/** How long a local git read may take. */
const GIT_TIMEOUT_SEC = 60;
/** How long the fetch of a branch may take. */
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
    // Exit 0 with no output is a file the revision lacks; any other exit is
    // a revision that does not read.
    const listed = await g(["ls-tree", "--name-only", ref, "--", path]);
    if (listed.code !== 0) return undefined;
    if (listed.stdout.trim() === "") return null;
    const shown = await g(["show", `${ref}:${path}`]);
    return shown.code === 0 ? shown.stdout : undefined;
  };
}

/**
 * The commit `branch` stands at on `remote` now, fetched into this clone. A
 * branch that cannot be fetched, or that the remote does not have, is a
 * failure: the copy the clone last fetched never stands in for it.
 */
export async function fetchedCommit(
  dir: string,
  remote: string,
  branch: string,
): Promise<Outcome<string, "unreadable">> {
  const ref = `refs/remotes/${remote}/${branch}`;
  const fetched = await gitIn(
    dir,
    FETCH_TIMEOUT_SEC,
  )(["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${branch}:${ref}`]);
  if (fetched.code !== 0)
    return failed(
      "unreadable",
      `${remote}/${branch} could not be fetched: ${oneLine(fetched.stderr)}`,
    );
  const commit = await gitIn(dir)([
    "rev-parse",
    "--verify",
    "-q",
    `${ref}^{commit}`,
  ]);
  return commit.code === 0
    ? ok(commit.stdout.trim())
    : failed("unreadable", `${remote}/${branch} names no commit`);
}

/** The branch a follow-up settles a merge into, and the one its settings come from. */
export interface Settling {
  integration: string;
  policy: string;
}

/**
 * Where a follow-up settles a merge, and where it reads its settings.
 * `reviewed` says whether the forge requires a pull request for changes into
 * a branch (`requiresPullRequest` holds the rule, bypass lists
 * included); it is asked of every branch but the remote's default branch
 * `defaulted`.
 *
 * The follow-up settles into the pull request's base, and reads that base's
 * settings, when the base differs from the integration branch `chosen` and
 * is the default branch or reviewed. Otherwise it settles into `chosen`,
 * and reads `chosen`'s settings when that is the default branch or
 * reviewed; an integration branch open to direct pushes keeps the default
 * branch's settings. A failed read fails the whole, so the follow-up never
 * reads settings from a branch it could not check.
 */
export async function settlingBranch(
  base: string,
  chosen: string,
  defaulted: string,
  reviewed: (branch: string) => Promise<Outcome<boolean, "unreadable">>,
): Promise<Outcome<Settling, "unreadable">> {
  const trusted = async (branch: string) =>
    branch === defaulted ? ok(true) : reviewed(branch);
  if (base !== chosen) {
    const own = await trusted(base);
    if (!own.ok) return own;
    if (own.value) return ok({ integration: base, policy: base });
  }
  const own = await trusted(chosen);
  return own.ok
    ? ok({ integration: chosen, policy: own.value ? chosen : defaulted })
    : own;
}
