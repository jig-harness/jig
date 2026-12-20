// Scope: decide the next action on a Hub-published pull request from stored facts.
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import {
  type PrDriveFacts,
  isPrDriveSettled,
} from "../core/eligibility/readiness.ts";

export type DriveTask = "conflict.resolve" | "review.respond" | "ci.repair";
type Pull = NonNullable<WorkerSnapshotFile["pr"]>;
type FailedCheck = NonNullable<WorkerSnapshotFile["failedChecks"]>[number];
type RoundRecord = {
  readonly headSha: string;
  readonly state: "active" | "ended";
} & (
  | { readonly kind: "review.respond" | "conflict.resolve" }
  | { readonly kind: "ci.repair"; readonly checkNames: readonly string[] }
);

export interface DriveFacts {
  /** Identity from the Hub's settled pr-open effect. */
  readonly publication?: Pick<Pull, "prNumber" | "branch"> & {
    readonly repo: string;
  };
  /** Trusted frozen facts for the current PR head and base, in one evidence revision. */
  readonly snapshot: WorkerSnapshotFile;
  readonly state: "open" | "closed";
  readonly isDraft: boolean;
  readonly held?: boolean;
  readonly stopped?: boolean;
  readonly drive?: PrDriveFacts;
  /** Complete includes a current reviewer witness when one is required. */
  readonly reviews: "complete" | "pending" | "needs-owner" | "draft-skipped";
  readonly checks: {
    readonly headSha: string;
    readonly state: "green" | "red" | "pending" | "needs-owner";
  };
  /** All committed rounds for the PR, across heads, including offers still claimable. */
  readonly rounds: readonly RoundRecord[];
}

interface RoundFence {
  readonly headSha: string;
  readonly evidenceRevision: number;
}

export type DriveDecision =
  | { readonly kind: "wait"; readonly reason: string }
  | (RoundFence & { readonly kind: "owner"; readonly reason: string })
  | (RoundFence & { readonly kind: "mark-ready" })
  | (RoundFence & {
      readonly kind: "review.respond" | "conflict.resolve";
      readonly round: number;
    })
  | (RoundFence & {
      readonly kind: "ci.repair";
      readonly round: number;
      readonly failedChecks: FailedCheck[];
    });

const TOTAL_ROUNDS = 10;
const CI_ROUNDS_PER_CHECK_ON_HEAD = 2;

function roundLimit(fence: RoundFence): DriveDecision {
  return { ...fence, kind: "owner", reason: "round-limit" };
}

function task(
  facts: DriveFacts,
  fence: RoundFence,
  kind: "review.respond" | "conflict.resolve",
): DriveDecision {
  const triedConflict =
    kind === "conflict.resolve" &&
    facts.rounds.some((round) => round.kind === "conflict.resolve");
  return facts.rounds.length >= TOTAL_ROUNDS || triedConflict
    ? roundLimit(fence)
    : { ...fence, kind, round: facts.rounds.length + 1 };
}

function repairChecks(facts: DriveFacts, fence: RoundFence): DriveDecision {
  const failures = facts.snapshot.failedChecks ?? [];
  if (!failures.length)
    return { kind: "wait", reason: "check-details-pending" };
  const repairs = facts.rounds
    .filter((round) => round.headSha === fence.headSha)
    .filter((round) => round.kind === "ci.repair");
  const remaining = failures.filter(
    ({ checkName }) =>
      repairs.filter((round) => round.checkNames.includes(checkName)).length <
      CI_ROUNDS_PER_CHECK_ON_HEAD,
  );
  if (facts.rounds.length >= TOTAL_ROUNDS || !remaining.length)
    return roundLimit(fence);
  const logged = remaining.filter((check) => check.logExcerpt?.trim());
  if (!logged.length)
    return remaining.length < failures.length
      ? roundLimit(fence)
      : { kind: "wait", reason: "check-details-pending" };
  return {
    ...fence,
    kind: "ci.repair",
    round: facts.rounds.length + 1,
    failedChecks: logged,
  };
}

function decideChecks(facts: DriveFacts, fence: RoundFence): DriveDecision {
  const { checks } = facts;
  if (checks.headSha !== fence.headSha || checks.state === "pending")
    return { kind: "wait", reason: "checks-pending" };
  if (checks.state === "needs-owner")
    return { ...fence, kind: "owner", reason: "checks-need-owner" };
  if (checks.state === "red") return repairChecks(facts, fence);
  return facts.isDraft
    ? { ...fence, kind: "mark-ready" }
    : { ...fence, kind: "owner", reason: "ready" };
}

const UNSETTLED_DRIVES: ReadonlySet<PrDriveFacts["state"]> = new Set([
  "driven",
  "refused",
  "silent",
  "unplaced",
]);

function blockedDrive(
  drive: PrDriveFacts | undefined,
  unresolvedThreads: number | undefined,
  fence: RoundFence,
): DriveDecision | undefined {
  if (drive && UNSETTLED_DRIVES.has(drive.state))
    return { kind: "wait", reason: "active-round" };
  const settled = isPrDriveSettled(
    drive,
    unresolvedThreads === undefined ? {} : { unresolvedThreads },
  );
  if (!settled.met) return { ...fence, kind: "owner", reason: settled.fact };
  return undefined;
}

function decideReviews(
  facts: DriveFacts,
  fence: RoundFence,
  openThreads: number | undefined,
): DriveDecision {
  const { snapshot } = facts;
  if (facts.reviews === "needs-owner")
    return { ...fence, kind: "owner", reason: "review-needs-owner" };
  const reviewsObserved =
    facts.reviews === "complete" ||
    (facts.reviews === "draft-skipped" && facts.isDraft);
  if (!reviewsObserved || openThreads === undefined)
    return { kind: "wait", reason: "reviews-pending" };
  if (
    snapshot.summaryFindings?.length ||
    snapshot.reviewPage ||
    openThreads > 50
  )
    return {
      ...fence,
      kind: "owner",
      reason: "review-inventory-outside-first-use",
    };
  if (openThreads) return task(facts, fence, "review.respond");

  return decideChecks(facts, fence);
}

function decide(facts: DriveFacts, pr: Pull): DriveDecision {
  const { snapshot, rounds } = facts;
  const fence = {
    headSha: pr.headSha,
    evidenceRevision: snapshot.evidenceRevision,
  };
  if (rounds.some((round) => round.state === "active"))
    return { kind: "wait", reason: "active-round" };
  if (facts.held || facts.stopped)
    return {
      ...fence,
      kind: "owner",
      reason: facts.stopped ? "stopped" : "held",
    };

  const threads = snapshot.threads?.filter((thread) => !thread.resolved);
  const interruption = blockedDrive(facts.drive, threads?.length, fence);
  if (interruption) return interruption;
  if (pr.mergeableState === "dirty")
    return task(facts, fence, "conflict.resolve");
  if (pr.mergeableState === "unknown")
    return { kind: "wait", reason: "mergeability-pending" };

  return decideReviews(facts, fence, threads?.length);
}

export function nextDriveRound(facts: DriveFacts): DriveDecision {
  const { publication, snapshot, state } = facts;
  const { pr } = snapshot;
  if (
    !publication ||
    !pr ||
    publication.repo !== snapshot.repo ||
    publication.prNumber !== pr.prNumber ||
    publication.branch !== pr.branch
  )
    return { kind: "wait", reason: "unpublished-pull" };
  if (state !== "open") return { kind: "wait", reason: "closed-pull" };
  return decide(facts, pr);
}
