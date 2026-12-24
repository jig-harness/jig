/** Competing Jig claims on this host share one mutex across worktrees. */
import { join } from "node:path";
import { withFileLock } from "../../../../../plugin/shared/file-lock.ts";
import { jigStatePath } from "../../../../../plugin/shared/state-dir.ts";
import type { ClaimResult } from "./claim.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";

interface ClaimLockWait {
  outcome: "retry";
  issue: string;
  why: "lock";
  reason: string;
}

/** Claim outcomes use 5 through 11 for failures of the tracker transport. */
export const CLAIM_EXIT = {
  claimed: 0,
  refused: 3,
  stood_down: 4,
  retry: 12,
} as const;

export type ClaimCommandResult = ClaimResult | ClaimLockWait;

/** The machine-local claim mutex identity for one canonical tracker issue. */
export function claimLockKey(
  tracker: Pick<Tracker, "adapter" | "team">,
  issue: string,
): string {
  const namespace =
    tracker.adapter === "github" ? tracker.team.toLowerCase() : tracker.team;
  return `${tracker.adapter}:${namespace}:${issue}`;
}

/** This machine-local lock is not a tracker conditional write or a cross-host lease. */
export async function withClaimLock<T extends { outcome: string }>(
  key: string,
  issue: string,
  body: () => Promise<T>,
): Promise<T | ClaimLockWait> {
  // Claims for one tracker issue share a short lock across worktrees. The
  // caller supplies the canonical adapter/team/issue identity, so unrelated
  // repositories do not serialize each other.
  const root = jigStatePath("tracker-claims");
  const safeKey = Buffer.from(key).toString("base64url");
  const result = await withFileLock(join(root, safeKey), body, {
    root,
    name: "claim",
    waitMs: 5000,
  });
  return (
    result?.value ?? {
      outcome: "retry",
      issue,
      why: "lock",
      reason:
        "another Jig claim holds this host's claim lock; wait for its result before retrying",
    }
  );
}
