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
  reviewedBranchOf,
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

/** The forge reads `settlingBranch` asks. */
export interface SettlingForge {
  /** The branch the pull request's policy is read from (`pullPolicyBranch`). */
  policy: () => Promise<Outcome<{ branch: string }, "unreadable">>;
  /** Whether the forge takes changes into `branch` by pull request only. */
  reviewed: (branch: string) => Promise<Outcome<boolean, "unreadable">>;
}

/**
 * The branch a follow-up settles a merge into and reads its settings from.
 * It is the pull request's base when that differs from the integration
 * branch `chosen` and the forge names it the pull request's policy branch
 * (`pullPolicyBranch`: it takes changes through pull requests only).
 * Otherwise it is `chosen` when that is the remote's default branch
 * `defaulted`, or the forge takes changes into it by pull request only;
 * an integration branch open to direct pushes gives way to `defaulted`.
 * A failed read fails the whole, so the follow-up never settles under a
 * branch it could not check.
 */
export async function settlingBranch(
  base: string,
  chosen: string,
  defaulted: string,
  forge: SettlingForge,
): Promise<Outcome<string, "unreadable">> {
  if (base !== chosen) {
    const read = await forge.policy();
    if (!read.ok) return read;
    if (read.value.branch === base) return ok(base);
  }
  if (chosen === defaulted) return ok(chosen);
  const reviewed = await forge.reviewed(chosen);
  if (!reviewed.ok) return reviewed;
  return ok(reviewed.value ? chosen : defaulted);
}

/**
 * `settlingBranch` for pull request `pr` of the clone at `dir`, asking the
 * forge; a base it takes other than `chosen` and `defaulted` is first
 * fetched to the remote's tip, so its settings are read from the branch as
 * it is, never a stale or missing copy, and a failed fetch fails the whole.
 */
export async function settlingBase(
  dir: string,
  remote: string,
  pr: number,
  branches: { base: string; chosen: string; defaulted: string },
): Promise<Outcome<string, "unreadable">> {
  const { base, chosen, defaulted } = branches;
  const branch = await settlingBranch(base, chosen, defaulted, {
    policy: async () => {
      const repo = await repoTarget(dir);
      return repo.ok ? pullPolicyBranch(repo.value, pr) : repo;
    },
    reviewed: reviewedBranchOf(dir),
  });
  if (!branch.ok || branch.value !== base || base === chosen) return branch;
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
