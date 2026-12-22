/**
 * The base worktree of a review session left without cleanup: its owner
 * file names it and this clone, its lease has expired, and its directory
 * has no holders. A session without an owner file belongs to the clone that
 * registers its base worktree. The base snapshot is disposable without the
 * usual worktree idle period.
 */
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import { ok, type Outcome } from "../../../../../plugin/shared/outcome.ts";
import {
  commonDirectory,
  isReviewBasePath,
  readReviewSession,
  reviewLeaseExpired,
  reviewLeaseRenewedMs,
  samePath,
  type ReviewSession,
} from "../../shared/review-session.ts";
import { gcGit, type GitOutcome } from "../git.ts";
import type { Collected } from "./worktree-guard.ts";
import { holderOf } from "./worktree-git.ts";
import type { Proof, Resource } from "../types.ts";

/** The `runtime` of the base snapshot of a review session left without cleanup. */
export const REVIEW_BASE = "review-base";

/** The session of `clone` whose base worktree is the registered worktree `path`. */
function sessionFor(path: string, clone: string): ReviewSession | null {
  if (!isReviewBasePath(path)) return null;
  const session = readReviewSession(dirname(path));
  if (session === null) return null;
  return session.clone === null || samePath(session.clone, clone)
    ? session
    : null;
}

async function cloneOf(repository: string): Promise<GitOutcome<string>> {
  const printed = await gcGit(repository, ["rev-parse", "--git-common-dir"]);
  return printed.ok ? ok(commonDirectory(repository, printed.value)) : printed;
}

/** Those of `worktrees`, registered in the clone of `repository`, that are base worktrees of its review sessions. */
export async function reviewSessionBases(
  worktrees: readonly string[],
  repository: string,
): Promise<GitOutcome<Set<string>>> {
  const candidates = worktrees.filter(isReviewBasePath);
  if (candidates.length === 0) return ok(new Set());
  const clone = await cloneOf(repository);
  if (!clone.ok) return clone;
  return ok(
    new Set(candidates.filter((path) => sessionFor(path, clone.value))),
  );
}

export function isReviewBase(resource: Resource): boolean {
  return (
    isMapping(resource.details) && resource.details.runtime === REVIEW_BASE
  );
}

function readLease(session: ReviewSession): Proof | undefined {
  try {
    if (reviewLeaseExpired(reviewLeaseRenewedMs(session.directory)))
      return undefined;
    return { state: "live", reason: "the review session's lease is current" };
  } catch (error) {
    return {
      state: "unverified",
      reason: `the review session's lease could not be read: ${error}`,
    };
  }
}

/** Why a session must be kept, or the evidence that it can be collected. */
export async function reviewSessionProof(
  session: ReviewSession,
): Promise<Proof> {
  const lease = readLease(session);
  if (lease !== undefined) return lease;

  const holders = await holderOf(session.directory);
  if (holders.held === true)
    return {
      state: "live",
      reason:
        "a process has a working directory or open file in the review session directory",
    };
  if (holders.held === null)
    return {
      state: "unverified",
      reason: `process holders could not be enumerated: ${holders.unknown}`,
    };
  return (
    readLease(session) ?? {
      state: "dead",
      reason:
        "the review session's lease expired and no process holds its directory",
    }
  );
}

const MISSING_SESSION =
  "no file of the review session names its base worktree and this clone";

export async function reviewBaseProof(
  resource: Resource,
  repository: string,
): Promise<Proof> {
  const clone = await cloneOf(repository);
  if (!clone.ok) return { state: "unverified", reason: clone.failure.reason };
  const session = sessionFor(resource.id, clone.value);
  return session === null
    ? { state: "unverified", reason: MISSING_SESSION }
    : reviewSessionProof(session);
}

/** Remove a review session's base worktree and its session directory. */
export async function collectReviewBase(
  resource: Resource,
  repository: string,
  remove: (repository: string, path: string) => Promise<Outcome<undefined>>,
): Promise<Collected> {
  const clone = await cloneOf(repository);
  if (!clone.ok) return { outcome: "refused", reason: clone.failure.reason };
  const session = sessionFor(resource.id, clone.value);
  if (session === null) return { outcome: "refused", reason: MISSING_SESSION };
  const proof = await reviewSessionProof(session);
  if (proof.state !== "dead")
    return { outcome: "refused", reason: proof.reason };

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
