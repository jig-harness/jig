/** Competing Jig claims on this host share one mutex across worktrees. */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../../../../shared/file-lock.ts";
import { attempt } from "../../../../shared/outcome.ts";
import { notedPickupClaim } from "../../../../dispatch/lib/pickup-claim.ts";
import { claimStillStands, type ClaimResult } from "./claim.ts";
import type { Tracker } from "./tracker/port.ts";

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

/** Recover a duplicate command only when this launch recorded its claim and still holds it. */
export async function replayPickupClaim(
  tracker: Tracker,
  root: string,
  key: string,
  person: string | undefined,
): Promise<Extract<ClaimResult, { outcome: "claimed" }> | null> {
  const read = attempt("unreadable", "the pickup's claim record", () => {
    const record = notedPickupClaim(key);
    return record?.workspace != null &&
      realpathSync(record.workspace.path) === realpathSync(root)
      ? record
      : null;
  });
  if (!read.ok) {
    console.error(
      `could not confirm an earlier claim of ${key}: ${read.failure.reason}`,
    );
    return null;
  }
  const record = read.value;
  if (record === null) return null;
  const served =
    record.batchItems?.find((item) => item.key === key)?.person ??
    record.servedPerson;
  if (served?.toLowerCase() !== person?.toLowerCase()) return null;

  const issue = await tracker.poolIssue(key);
  if (issue === null) return null;
  const state = tracker.stateName("in_progress", issue.nativeType ?? null);
  if (state === null || issue.state.name.toLowerCase() !== state.toLowerCase())
    return null;
  const claimant =
    served === undefined ? await tracker.viewer() : await tracker.user(served);
  const claimed = { outcome: "claimed" as const, issue: key, claimant, state };
  return (await claimStillStands(tracker, key, claimed)) === null
    ? claimed
    : null;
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
  const root = join(homedir(), ".local", "state", "jig", "tracker-claims");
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
