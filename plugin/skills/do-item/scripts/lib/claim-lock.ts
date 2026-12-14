/** Competing Jig claims on this host share one mutex across worktrees. */
import { homedir } from "node:os";
import { join } from "node:path";
import { swallow } from "../../../../shared/errors.ts";
import { withFileLock } from "../../../../shared/file-lock.ts";
import {
  ambiguousClaimReason,
  unnotedClaimReason,
} from "../../../../dispatch/lib/pickup-refusal.ts";
import {
  beginPickupClaim,
  notePickupClaim,
  refusePickupClaim,
  type PickupClaimAttempt,
} from "../../../../dispatch/lib/pickup-claim.ts";
import { claimStillStands, type ClaimResult } from "./claim.ts";
import {
  claimMarkerOutcomeForLaunch,
  foreignHoldingClaimMarker,
} from "./claim-token.ts";
import type { PoolIssue, Tracker } from "./tracker/port.ts";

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

function stateRefusal(
  key: string,
  reason: string,
  issue?: PoolIssue | null,
): ClaimResult {
  return {
    outcome: "refused",
    issue: key,
    why: "state",
    reason,
    ...(issue?.updatedAt === undefined ? {} : { updatedAt: issue.updatedAt }),
  };
}

/**
 * A failed claim operation may have moved the item before its response was
 * lost. Do not attribute it to this launch: surface the ambiguity for the
 * dispatcher's recovery path only when the tracker still shows exactly the
 * intended claim.
 */
async function ambiguousClaim(
  tracker: Tracker,
  key: string,
  person: string | undefined,
  launch: string,
): Promise<ClaimResult | null> {
  const issue = await tracker.poolIssue(key).catch(() => null);
  if (issue === null) return null;
  const claimant =
    person === undefined ? await tracker.viewer() : await tracker.user(person);
  const state = tracker.stateName("in_progress", issue.nativeType ?? null);
  if (state === null) return null;
  const claimed = { outcome: "claimed" as const, issue: key, claimant, state };
  if ((await claimStillStands(tracker, key, claimed)) !== null) return null;
  return stateRefusal(
    key,
    `${ambiguousClaimReason(launch, key)} after a sent request lost its response; recover the ambiguous claim before another pickup`,
    issue,
  );
}

/**
 * Establish whether this launch already started the item before attempting
 * another write. The launch's binding and identity have been verified in SQLite.
 */
async function replayPickupClaim(
  tracker: Tracker,
  { launch, item: key, previous }: PickupClaimAttempt,
  person: string | undefined,
  usesMarker: boolean,
): Promise<ClaimResult | null> {
  // An indeterminate intent alone says only that this launch planned a
  // tracker write. Replaying it over a matching assignee and state would
  // otherwise attribute a person's independent start to this launch.
  if (previous === "indeterminate") {
    if (!usesMarker) return null;
    const markerOutcome = await claimMarkerOutcomeForLaunch(
      tracker,
      key,
      launch,
    );
    if (markerOutcome === null) return null;
    // A launch marker is written before the tracker mutation. Reconciliation
    // needs its own post-write `claimed` outcome, not merely the marker. A
    // live marker with no such outcome is ambiguous: it can precede either a
    // failed write or an interrupted, landed one, so never retry a write or
    // attribute the current item to this launch.
    if (markerOutcome !== "claimed")
      return {
        outcome: "stood_down",
        issue: key,
        reason: `launch record ${launch} may have written ${key}, but its marker has no post-write claim record; recover the ambiguous claim before another pickup`,
      };
  }
  return replayRecordedClaim(
    tracker,
    key,
    launch,
    previous,
    person,
    usesMarker,
  );
}

/** Re-read a recorded claim and confirm that no later marker supersedes it. */
async function replayRecordedClaim(
  tracker: Tracker,
  key: string,
  launch: string,
  previous: PickupClaimAttempt["previous"],
  person: string | undefined,
  usesMarker: boolean,
): Promise<ClaimResult | null> {
  const issue = await tracker.poolIssue(key);
  if (previous === "refused")
    return stateRefusal(
      key,
      `launch record ${launch} already refused its claim of ${key}`,
      issue,
    );
  const state =
    issue === null
      ? null
      : tracker.stateName("in_progress", issue.nativeType ?? null);
  if (state === null || issue?.state.name.toLowerCase() !== state.toLowerCase())
    return previous === "claimed"
      ? stateRefusal(
          key,
          `launch record ${launch} had claimed ${key}, but it is now ${issue?.state.name ?? "unreadable"}`,
          issue,
        )
      : null;
  const claimant =
    person === undefined ? await tracker.viewer() : await tracker.user(person);
  const claimed = { outcome: "claimed" as const, issue: key, claimant, state };
  const changed = await claimStillStands(tracker, key, claimed);
  if (changed !== null)
    return stateRefusal(
      key,
      `launch record ${launch} holds ${key}, but its tracker claim cannot be confirmed: ${changed}`,
      issue,
    );
  if (
    usesMarker &&
    (await foreignHoldingClaimMarker(
      tracker,
      key,
      launch,
      previous === "claimed",
    ))
  )
    return stateRefusal(
      key,
      `another session's tracker claim marker still holds ${key}`,
      issue,
    );
  return claimed;
}

/** Reconcile this launch's claim and settle its intent while holding the host lock. */
export async function claimUnderLock(
  tracker: Tracker,
  root: string,
  key: string,
  person: string | undefined,
  usesMarker: boolean,
  body: () => Promise<ClaimResult>,
): Promise<ClaimResult> {
  const begun = await beginPickupClaim(key, root, person);
  if (!begun.ok) return stateRefusal(key, begun.failure.reason);
  const pending = begun.value;
  if (pending === null) return body();
  // If a tracker call throws, the original failure propagates and the
  // committed indeterminate intent is available for the retry.
  // A new intent is only a promise to try the tracker write. It is not
  // evidence that an already-started item belongs to this launch: someone
  // else can start it between the dispatch read and our first write. Replay
  // only an attempt that has already reached an indeterminate or claimed
  // outcome.
  let claimed: ClaimResult;
  try {
    claimed =
      pending.previous === null
        ? await body()
        : ((await replayPickupClaim(tracker, pending, person, usesMarker)) ??
          (await body()));
  } catch (error) {
    const ambiguous = await ambiguousClaim(
      tracker,
      key,
      person,
      pending.launch,
    );
    if (ambiguous === null) throw error;
    claimed = ambiguous;
  }
  if (claimed.outcome !== "claimed") {
    const recorded = refusePickupClaim(pending);
    if (!recorded.ok) console.error(recorded.failure.reason);
    return claimed;
  }
  const saved = notePickupClaim(key);
  const note = saved.ok
    ? saved.value
    : { noted: false as const, why: saved.failure.reason };
  if (!note.noted) {
    const issue = await tracker
      .poolIssue(key, AbortSignal.timeout(5_000))
      .catch((error: unknown) => {
        swallow(
          error,
          "the landed tracker claim could not be read for its updatedAt",
        );
        return null;
      });
    return stateRefusal(
      key,
      `${unnotedClaimReason(pending.launch, key)}: ${note.why}`,
      issue,
    );
  }
  if (note.chargeFailed !== undefined)
    console.error(
      `the claim of ${key} was noted, but its priorities charge was not written: ${note.chargeFailed}`,
    );
  return claimed;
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
