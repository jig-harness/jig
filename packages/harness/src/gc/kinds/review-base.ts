/**
 * The base worktree of a review session left without cleanup: its session
 * file names it and this clone, and no process holds it. Its base snapshot
 * carries no work, so the idle guard for worktrees does not apply.
 */
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import type { Outcome } from "../../../../../plugin/shared/outcome.ts";
import {
  isReviewBasePath,
  readReviewSession,
  samePath,
} from "../../shared/review-session.ts";
import type { Collected } from "./worktree-guard.ts";
import { holderOf } from "./worktree-git.ts";
import type { Proof, Resource } from "../types.ts";

/** The `runtime` of the base snapshot of a review session left without cleanup. */
export const REVIEW_BASE = "review-base";

/** Whether `path` is the base worktree of a review session of `repository`, named by its session file. */
export function isReviewSessionBase(path: string, repository: string): boolean {
  if (!isReviewBasePath(path)) return false;
  const session = readReviewSession(dirname(path));
  return (
    session !== null &&
    samePath(session.root, repository) &&
    samePath(session.baseTree, path)
  );
}

export function isReviewBase(resource: Resource): boolean {
  return (
    isMapping(resource.details) && resource.details.runtime === REVIEW_BASE
  );
}

/** Why a review session's base worktree may be collected, or the evidence keeping it. */
export async function reviewBaseProof(
  resource: Resource,
  repository: string,
): Promise<Proof> {
  const session = readReviewSession(dirname(resource.id));
  if (
    session === null ||
    !samePath(session.root, repository) ||
    !samePath(session.baseTree, resource.id)
  )
    return {
      state: "unverified",
      reason:
        "the review session's session file no longer names its base worktree",
    };
  const holders = await holderOf(resource.id);
  if (holders.held === true)
    return {
      state: "live",
      reason:
        "a process has a working directory or open file inside the review session's base worktree",
    };
  if (holders.held === null)
    return {
      state: "unverified",
      reason: `process holders could not be enumerated: ${holders.unknown}`,
    };
  return {
    state: "dead",
    reason:
      "review session's base worktree holds no work, and no process holds it",
  };
}

/** Remove a review session's base worktree and its session directory. */
export async function collectReviewBase(
  resource: Resource,
  repository: string,
  remove: (repository: string, path: string) => Promise<Outcome<undefined>>,
): Promise<Collected> {
  const session = readReviewSession(dirname(resource.id));
  if (
    session === null ||
    !samePath(session.root, repository) ||
    !samePath(session.baseTree, resource.id)
  )
    return {
      outcome: "refused",
      reason:
        "the review session's session file no longer names its base worktree",
    };
  const removed = await remove(repository, resource.id);
  if (!removed.ok) return { outcome: "failed", reason: removed.failure.reason };
  rmSync(session.directory, { recursive: true, force: true });
  return {
    outcome: "collected",
    reason:
      "removed the review session's base worktree and its session directory",
    details: {
      ...(isMapping(resource.details) ? resource.details : {}),
      sessionDirectory: session.directory,
    },
  };
}
