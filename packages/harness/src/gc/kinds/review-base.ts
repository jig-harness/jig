/**
 * The base worktree of a review session left without cleanup: its session
 * file names it and this clone, its lease has expired, and its directory
 * has no holders. The base snapshot is disposable without the usual
 * worktree idle period.
 */
import { rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import type { Outcome } from "../../../../../plugin/shared/outcome.ts";
import {
  isReviewBasePath,
  reviewLeaseExpired,
  readReviewSession,
  samePath,
  type ReviewSession,
} from "../../shared/review-session.ts";
import type { Collected } from "./worktree-guard.ts";
import { holderOf } from "./worktree-git.ts";
import type { Proof, Resource } from "../types.ts";

/** The `runtime` of the base snapshot of a review session left without cleanup. */
export const REVIEW_BASE = "review-base";

function sessionFor(path: string, repository: string): ReviewSession | null {
  if (!isReviewBasePath(path)) return null;
  const session = readReviewSession(dirname(path));
  return session !== null &&
    samePath(session.root, repository) &&
    samePath(session.baseTree, path)
    ? session
    : null;
}

/** Whether `path` is the base worktree named by a review session of `repository`. */
export function isReviewSessionBase(path: string, repository: string): boolean {
  return sessionFor(path, repository) !== null;
}

export function isReviewBase(resource: Resource): boolean {
  return (
    isMapping(resource.details) && resource.details.runtime === REVIEW_BASE
  );
}

function readLease(session: ReviewSession): Proof | undefined {
  try {
    if (
      reviewLeaseExpired(
        statSync(join(session.directory, "session.json")).mtimeMs,
      )
    )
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
  env?: NodeJS.ProcessEnv,
): Promise<Proof> {
  const lease = readLease(session);
  if (lease !== undefined) return lease;

  const holders = await holderOf(session.directory, 30, env);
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
  "the review session's session file no longer names its base worktree";

export async function reviewBaseProof(
  resource: Resource,
  repository: string,
): Promise<Proof> {
  const session = sessionFor(resource.id, repository);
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
  const session = sessionFor(resource.id, repository);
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
