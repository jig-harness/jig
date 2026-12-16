/** A stopped drive can leave a published head behind when the branch is rewritten. */
import { idleAtRecordedHead } from "../../../shared/idle-holder.ts";
import { treeDrivers } from "../../../skills/drive-pr/scripts/lib/state/tree-drivers.ts";
import { cwdHolders } from "../../../shared/process-cwd.ts";
import { parseGitWorktreeList } from "../../../shared/orca-workspace/git.ts";
import type { Context } from "../../../shared/orca-workspace/runner.ts";
import { peekCloneKey } from "../../../skills/drive-pr/scripts/lib/state/clone-key.ts";
import { worktreePathKey } from "../../../skills/drive-pr/scripts/lib/state/actor.ts";
import { lastStopEvent } from "../../../skills/drive-pr/scripts/lib/state/events.ts";
import type { Ledger } from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { DRIVE_EXIT } from "../../../skills/drive-pr/scripts/lib/status/terminal-states.ts";

/** Only full commits the driver counted or verified at the forge are evidence. */
export function stoppedHeads(ledger: Ledger): string[] {
  if (ledger.driver.state !== "stopped") return [];
  return [
    ledger.lastCountedHead,
    ledger.attemptsHead,
    ledger.verifiedSha,
  ].filter((sha) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha));
}

export function replaceable(ledger: Ledger): boolean {
  return (
    stoppedHeads(ledger).length > 0 &&
    ledger.driver.exit !== DRIVE_EXIT.WORKTREE_UNCLEAN &&
    lastStopEvent(ledger.events ?? [])?.leftWork !== true
  );
}

/** Git keeps concurrent edits that would be lost by a hard reset. Refuse even
 * unrelated edits or untracked files, or a process scan that cannot finish. */
export function recoverCheckout(
  ctx: Context,
  path: string,
  branch: string,
  at: string,
  head: string,
  scan = cwdHolders,
): boolean {
  const git = (...args: string[]) => ctx.run(["git", "-C", path, ...args]);
  const equals = (value: string, ...args: string[]) => {
    const result = git(...args);
    return result.status === 0 && result.stdout.trim() === value;
  };
  if (!idleAtRecordedHead(ctx, path, branch, at, treeDrivers, scan))
    return false;
  return (
    equals(`refs/heads/${branch}`, "symbolic-ref", "-q", "HEAD") &&
    equals(at, "rev-parse", "HEAD") &&
    git("reset", "--keep", head).status === 0 &&
    equals(head, "rev-parse", "HEAD")
  );
}

export const UNRECORDED_BRANCH =
  "the local branch is not at a recorded pull request head";
export interface RemovedTree {
  actor: string;
  clone: string;
  previous: readonly string[];
}

/** A removed tree can leave its local branch behind. Move only that exact
 * known ref, and only while no worktree holds it or the original actor. */
export function prepareReplacement(
  ctx: Context,
  path: string,
  branch: string,
  head: string,
  removed: RemovedTree,
): string | null {
  const git = (...args: string[]) => ctx.run(["git", "-C", path, ...args]);
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (
    common.status !== 0 ||
    !common.stdout.trim() ||
    peekCloneKey(common.stdout.trim()) !== removed.clone
  )
    return "the replacement would open in another clone";
  const ref = `refs/heads/${branch}`;
  const read = git("rev-parse", "--verify", "--quiet", ref);
  const at = read.stdout.trim();
  if (read.status !== 0 && read.status !== 1)
    return "the local branch cannot be read";
  if (read.status === 0 && at !== head && !removed.previous.includes(at))
    return UNRECORDED_BRANCH;
  if (at !== head && read.status === 0) {
    const fetch = git("fetch", "--quiet", "--no-tags", "origin", ref);
    if (fetch.status !== 0) return "cannot fetch the replacement branch";
  }
  const listed = git("worktree", "list", "--porcelain", "-z");
  const trees = parseGitWorktreeList(listed.stdout);
  if (
    listed.status !== 0 ||
    trees.length === 0 ||
    trees.some(
      (tree) =>
        tree.branch === branch ||
        `wt-${worktreePathKey(tree.path)}` === removed.actor,
    )
  )
    return "the original tree or a checkout of the branch may still exist";
  if (
    read.status === 0 &&
    at !== head &&
    git("update-ref", "--no-deref", ref, head, at).status !== 0
  )
    return "the recorded branch could not be advanced";
  return null;
}
