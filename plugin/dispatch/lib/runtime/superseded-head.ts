/** A stopped drive can leave a published head behind when the branch is rewritten. */
import { attempt } from "../../../shared/outcome.ts";
import { sameReplacement, replacementSetup } from "./replacement-setup.ts";
import { idleAtRecordedHead } from "../../../shared/idle-holder.ts";
import { treeDrivers } from "../../../skills/drive-pr/scripts/lib/state/tree-drivers.ts";
import { cwdHolders } from "../../../shared/process-cwd.ts";
import { parseGitWorktreeList } from "../../../shared/orca-workspace/git.ts";
import { type Context, output } from "../../../shared/orca-workspace/runner.ts";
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
  drivers = treeDrivers,
  beforeMove?: () => string | null,
): string | null {
  const veto = idleAtRecordedHead(ctx, path, branch, at, drivers, scan);
  if (veto !== null) return veto;
  const check = (expected: string | null, ...args: string[]) => {
    const result = ctx.run([
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-C",
      path,
      ...args,
    ]);
    if (result.status !== 0)
      return `git ${args[0]} failed (exit ${result.status}): ${output(result)}`;
    return expected === null || result.stdout.trim() === expected
      ? null
      : `git ${args[0]} did not confirm ${expected}`;
  };
  return (
    check(`refs/heads/${branch}`, "symbolic-ref", "-q", "HEAD") ??
    check(at, "rev-parse", "HEAD") ??
    beforeMove?.() ??
    check(
      null,
      "checkout",
      "--no-overwrite-ignore",
      "-B",
      branch,
      head,
      "--",
    ) ??
    check(head, "rev-parse", "HEAD")
  );
}

const UNRECORDED_BRANCH =
  "the local branch is not at a recorded pull request head";
/** Why a replacement was not prepared. `structural` is the stable fact a caller branches on; `reason` is for a person. */
export interface ReplacementRefusal {
  reason: string;
  structural: boolean;
}
export interface RemovedTree {
  actor: string;
  clone: string;
  previous: readonly string[];
  request: number;
  pr: number;
  listed?: string;
}

type Git = (...args: string[]) => ReturnType<Context["run"]>;

function branchAt(
  git: Git,
  ref: string,
  head: string,
  authorized: (at: string) => boolean,
): { at: string | null } | { reason: string } {
  const read = git("rev-parse", "--verify", "--quiet", ref);
  if (read.status === 1) return { at: null };
  if (read.status !== 0)
    return {
      reason: `cannot read the local branch (exit ${read.status}): ${output(read)}`,
    };
  const at = read.stdout.trim();
  if (!authorized(at)) return { reason: UNRECORDED_BRANCH };
  if (at === head) return { at };
  const fetch = git("fetch", "--quiet", "--no-tags", "origin", ref);
  if (fetch.status !== 0)
    return {
      reason: `cannot fetch the replacement branch (exit ${fetch.status}): ${output(fetch)}`,
    };
  return { at };
}

/** Refuse competing trees, including one the runtime did not list. */
function checkout(
  git: Git,
  branch: string,
  removed: RemovedTree,
): { path: string | null } | { reason: string } {
  const listed = git("worktree", "list", "--porcelain", "-z");
  if (listed.status !== 0)
    return {
      reason: `cannot list worktrees (exit ${listed.status}): ${output(listed)}`,
    };
  const trees = parseGitWorktreeList(listed.stdout);
  const held = trees.filter((t) => t.branch === branch);
  if (
    !trees.length ||
    held.length > 1 ||
    trees.some(
      (t) =>
        t.branch !== branch &&
        `wt-${worktreePathKey(t.path)}` === removed.actor,
    )
  )
    return {
      reason:
        "the original tree or a competing checkout of the branch may still exist",
    };
  const path = held[0]?.path ?? null;
  if (removed.listed !== undefined && removed.listed !== path)
    return { reason: "the listed checkout does not match the branch holder" };
  return { path };
}

/** An unheld branch left after removal may move from its recorded head.
 * A checkout created by a previous open must still be idle at the PR head. */
export function prepareReplacement(
  ctx: Context,
  path: string,
  branch: string,
  head: string,
  removed: RemovedTree,
  drivers = treeDrivers,
  scan = cwdHolders,
): ReplacementRefusal | null {
  const result = attempt("unreadable", "the replacement checkout", () =>
    prepareBoundTree(ctx, path, branch, head, removed, drivers, scan),
  );
  if (!result.ok) return { reason: result.failure.reason, structural: false };
  const reason = result.value;
  return reason === null
    ? null
    : { reason, structural: reason === UNRECORDED_BRANCH };
}

function prepareBoundTree(
  ctx: Context,
  path: string,
  branch: string,
  head: string,
  removed: RemovedTree,
  drivers: typeof treeDrivers,
  scan: typeof cwdHolders,
): string | null {
  const git = (...args: string[]) => ctx.run(["git", "-C", path, ...args]);
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common.status !== 0 || !common.stdout.trim())
    return `cannot read the git common directory (exit ${common.status}): ${output(common)}`;
  if (peekCloneKey(common.stdout.trim()) !== removed.clone)
    return "the replacement would open in another clone";
  const ref = `refs/heads/${branch}`;
  const tree = checkout(git, branch, removed);
  if ("reason" in tree) return tree.reason;
  const held = tree.path;
  const proof = branchAt(git, ref, head, (at) =>
    held === null
      ? at === head || removed.previous.includes(at)
      : sameReplacement(ctx, held, branch, at, removed),
  );
  if ("reason" in proof) return proof.reason;
  if (held !== null) {
    if (proof.at === null) return UNRECORDED_BRANCH;
    if (proof.at === head)
      return idleAtRecordedHead(ctx, held, branch, head, drivers, scan);
    // Keep the old binding until Git has moved. Either side of an interrupted
    // checkout remains provable on the next attempt.
    return recoverCheckout(
      ctx,
      held,
      branch,
      proof.at,
      head,
      scan,
      drivers,
      () => {
        if (sameReplacement(ctx, held, branch, head, removed)) return null;
        const write = replacementSetup(ctx, branch, head, removed).onAttached(
          held,
          false,
        );
        return write.ok ? null : write.failure.reason;
      },
    );
  }
  if (proof.at === null || proof.at === head) return null;
  const advanced = git("update-ref", "--no-deref", ref, head, proof.at);
  return advanced.status === 0
    ? null
    : `cannot advance the recorded branch (exit ${advanced.status}): ${output(advanced)}`;
}
