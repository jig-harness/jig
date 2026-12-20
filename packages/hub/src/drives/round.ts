// Scope: decide the next action on a Hub-published pull request from stored facts.
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import {
  type PrDriveFacts,
  isPrDriveSettled,
} from "../core/eligibility/readiness.ts";

export type DriveTask = "conflict.resolve" | "review.respond" | "ci.repair";
type Pull = NonNullable<WorkerSnapshotFile["pr"]>;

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
  readonly reviews: "complete" | "pending" | "needs-owner";
  readonly checks: {
    readonly headSha: string;
    readonly state: "green" | "red" | "pending" | "needs-owner";
  };
  /** All committed rounds for the PR, across heads, including offers still claimable. */
  readonly rounds: readonly {
    readonly headSha: string;
    readonly kind: DriveTask;
    readonly state: "active" | "ended";
  }[];
}

interface RoundFence {
  readonly headSha: string;
  readonly evidenceRevision: number;
}

export type DriveDecision =
  | { readonly kind: "wait"; readonly reason: string }
  | (RoundFence & { readonly kind: "owner"; readonly reason: string })
  | (RoundFence & { readonly kind: "mark-ready" })
  | (RoundFence & { readonly kind: DriveTask; readonly round: number });

const TOTAL_ROUNDS = 10;
const CI_ROUNDS_PER_HEAD = 2;
const CONFLICT_ROUNDS_PER_HEAD = 1;

function budgetSpent(facts: DriveFacts, kind: DriveTask, headSha: string) {
  if (facts.rounds.length >= TOTAL_ROUNDS) return true;
  if (kind === "review.respond") return false;
  const onHead = facts.rounds.filter(
    (round) => round.headSha === headSha && round.kind === kind,
  ).length;
  return (
    onHead >=
    (kind === "ci.repair" ? CI_ROUNDS_PER_HEAD : CONFLICT_ROUNDS_PER_HEAD)
  );
}

function task(
  facts: DriveFacts,
  fence: RoundFence,
  kind: DriveTask,
): DriveDecision {
  return budgetSpent(facts, kind, fence.headSha)
    ? { ...fence, kind: "owner", reason: "round-limit" }
    : { ...fence, kind, round: facts.rounds.length + 1 };
}

function decideChecks(facts: DriveFacts, fence: RoundFence): DriveDecision {
  const { snapshot, checks } = facts;
  if (checks.headSha !== fence.headSha || checks.state === "pending")
    return { kind: "wait", reason: "checks-pending" };
  if (checks.state === "needs-owner")
    return { ...fence, kind: "owner", reason: "checks-need-owner" };
  if (checks.state === "red") {
    if (!snapshot.failedChecks?.length)
      return { kind: "wait", reason: "check-details-pending" };
    return task(facts, fence, "ci.repair");
  }
  return facts.isDraft
    ? { ...fence, kind: "mark-ready" }
    : { ...fence, kind: "owner", reason: "ready" };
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
  const settled = isPrDriveSettled(facts.drive, {
    ...(threads && { unresolvedThreads: threads.length }),
  });
  if (!settled.met) return { ...fence, kind: "owner", reason: settled.fact };

  if (pr.mergeableState === "dirty")
    return task(facts, fence, "conflict.resolve");
  if (pr.mergeableState === "unknown")
    return { kind: "wait", reason: "mergeability-pending" };

  if (facts.reviews === "needs-owner")
    return { ...fence, kind: "owner", reason: "review-needs-owner" };
  if (facts.reviews !== "complete" || threads === undefined)
    return { kind: "wait", reason: "reviews-pending" };
  if (
    snapshot.summaryFindings?.length ||
    snapshot.reviewPage ||
    threads.length > 50
  )
    return {
      ...fence,
      kind: "owner",
      reason: "review-inventory-outside-first-use",
    };
  if (threads.length) return task(facts, fence, "review.respond");

  return decideChecks(facts, fence);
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
