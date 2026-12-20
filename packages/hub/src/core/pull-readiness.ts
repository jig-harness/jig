// The merge judgment for one GitHub comparison and the default-branch policy
// read with it. Authority to send a merge is a separate decision.
import type { ForgeObservation } from "@jig/protocol/contract";

type Pull = Omit<ForgeObservation, "sourceRevision">;
type Review = NonNullable<Pull["approvalEvidence"]>["events"][number];

export const MERGE_REASONS = [
  "evidence",
  "draft",
  "checks",
  "check-failed",
  "threads",
  "review",
  "approval",
  "conflict",
  "changes-requested",
  "behind-base",
  "hold",
  "stop",
  "human-gate",
  "jig-working",
] as const;
export type MergeReason = (typeof MERGE_REASONS)[number];

export interface MergeFileEvidence {
  /** Complete for this comparison, including the old side of renames. */
  readonly paths: readonly string[];
  /** From the governed read of policy on the default branch. */
  readonly protectedGlobs: readonly string[];
  readonly checkRequired: boolean;
  readonly whenReady?: boolean;
}

export interface MergePolicy {
  readonly dashboardMerge?: Omit<MergeFileEvidence, "paths">;
  readonly revision: string | null;
  readonly requiredChecks: readonly string[];
  readonly reviewerApp: string | null;
  readonly reviewerPattern: string | null;
  readonly reviewWitness: {
    readonly mode: "sticky" | "review_object";
    readonly logins: readonly string[];
    readonly requireBot: boolean;
    readonly stickyMarker: string;
    readonly shaMarker: string;
  } | null;
  readonly holdLabels: readonly string[];
}

export interface PullCheck {
  readonly id: string;
  readonly kind: "CheckRun" | "StatusContext";
  readonly name: string;
  readonly app: string | null;
  readonly required: boolean;
  readonly status: "pending" | "passed" | "failed";
  readonly startedAtMs: number | null;
  readonly reviewSkipped: boolean;
}

export interface PullReadinessFacts {
  readonly headBranch?: {
    readonly name: string;
    readonly repositoryId: string;
  };
  readonly fingerprint?: string;
  /** Null when the governed comparison could not be read in full. */
  readonly changedFiles?: {
    readonly headSha: string;
    readonly baseSha: string;
    readonly paths: readonly string[];
    readonly files?: readonly {
      readonly path: string;
      readonly previousPath?: string;
      readonly additions: number;
      readonly deletions: number;
    }[];
  } | null;
  readonly policy: MergePolicy | null;
  readonly checks: readonly PullCheck[] | null;
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  readonly mergeState: string | null;
  readonly threadsComplete: boolean;
  readonly reviewedHead: boolean;
}

export interface PullJudgment {
  readonly headBranch?: PullReadinessFacts["headBranch"];
  readonly checkDetails?: readonly Pick<
    PullCheck,
    "name" | "required" | "status"
  >[];
  readonly fingerprint?: string;
  readonly changedFiles?: NonNullable<PullReadinessFacts["changedFiles"]>;
  readonly files?: MergeFileEvidence;
  readonly reasons: readonly MergeReason[];
  readonly checks: "queued" | "failed" | "passed" | null;
}

export function activeReviews(events: readonly Review[]) {
  const active = new Map<string, Review>();
  for (const event of events) {
    if (event.action === "approved" || event.action === "changes-requested")
      active.set(event.reviewerId, event);
    if (event.action === "dismissed") {
      const current = active.get(event.reviewerId);
      if (
        current &&
        "reviewId" in current &&
        current.reviewId === event.reviewId
      )
        active.delete(event.reviewerId);
    }
  }
  return [...active.values()];
}

function reviewsAtHead(pull: Pull): MergeReason[] {
  const evidence = pull.approvalEvidence;
  if (evidence?.coverage !== "complete") return ["evidence"];
  const active = activeReviews(evidence.events);
  const approvals = active.filter((event) => event.action === "approved");
  const requested =
    evidence.forgeDecision === "changes-requested" ||
    active.some((event) => event.action === "changes-requested");
  if (requested) return ["changes-requested"];
  if (evidence.forgeDecision === "unavailable") return ["evidence"];
  if (evidence.forgeDecision === "review-required") return ["approval"];
  if (evidence.forgeDecision !== "approved") return [];
  // The forge decides who qualifies. Require its decision to be backed by
  // reviews of this head, even where branch protection retains older reviews.
  return approvals.length > 0 &&
    approvals.every(
      (review) =>
        "reviewedHeadSha" in review && review.reviewedHeadSha === pull.headSha,
    )
    ? []
    : ["evidence"];
}

/** When order is unknown, both attempts are possible and either can block. */
function supersedes(newer: PullCheck, older: PullCheck) {
  return (
    newer.kind === older.kind &&
    newer.app === older.app &&
    newer.name === older.name &&
    newer.startedAtMs !== null &&
    older.startedAtMs !== null &&
    newer.startedAtMs > older.startedAtMs
  );
}

function checkResult(facts: PullReadinessFacts): PullJudgment["checks"] {
  if (!facts.policy || !facts.checks) return null;
  const { requiredChecks, reviewerApp, reviewerPattern } = facts.policy;
  const pattern =
    reviewerPattern === null ? null : new RegExp(reviewerPattern, "i");
  const current = facts.checks.filter(
    (check) => !facts.checks?.some((other) => supersedes(other, check)),
  );
  const reviewers = current.filter(
    ({ kind, app, name }) =>
      kind === "CheckRun" &&
      (reviewerApp === null || app === reviewerApp) &&
      pattern?.test(name),
  );
  const required = current.filter(
    ({ required, name }) => required || requiredChecks.includes(name),
  );
  if ([...required, ...reviewers].some(({ status }) => status === "failed"))
    return "failed";
  if (
    required.some(({ status }) => status === "pending") ||
    requiredChecks.some(
      (name) => !required.some((check) => check.name === name),
    ) ||
    (pattern && !reviewers.length) ||
    reviewers.some(
      ({ status, reviewSkipped }) => status !== "passed" || reviewSkipped,
    )
  )
    return "queued";
  return "passed";
}

function forgeReasons(pull: Pull, facts: PullReadinessFacts): MergeReason[] {
  const reasons = reviewsAtHead(pull);
  if (facts.mergeable === "CONFLICTING") reasons.push("conflict");
  else if (facts.mergeable !== "MERGEABLE") reasons.push("evidence");
  if (facts.mergeState === "BEHIND") reasons.push("behind-base");
  return reasons;
}

/** Merge states under which the forge lets it merge now. `UNSTABLE` is a check
 * that is not required and has not passed. */
const MERGES_NOW = new Set<string | null>(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

export function judgePull(
  pull: Pull,
  facts: PullReadinessFacts,
  complete: boolean,
): PullJudgment {
  if (pull.state === "merged" || pull.state === "closed")
    return { reasons: [], checks: null };
  const reasons = new Set(forgeReasons(pull, facts));
  const checks = checkResult(facts);
  if (
    !complete ||
    !facts.threadsComplete ||
    pull.state !== "open" ||
    pull.isDraft === undefined ||
    pull.unresolvedThreadCount === undefined ||
    !pull.pullLabels ||
    !checks
  )
    reasons.add("evidence");
  if (pull.isDraft) reasons.add("draft");
  if (pull.unresolvedThreadCount) reasons.add("threads");
  if (checks === "queued") reasons.add("checks");
  if (checks === "failed") reasons.add("check-failed");
  if (facts.policy?.reviewWitness && !facts.reviewedHead) reasons.add("review");
  if (
    facts.policy?.holdLabels.some((label) => pull.pullLabels?.includes(label))
  )
    reasons.add("hold");
  // The merge state also covers forge rules whose required check hasn't
  // appeared in the rollup yet and rules this read cannot enumerate.
  if (!reasons.size && !MERGES_NOW.has(facts.mergeState))
    reasons.add("evidence");
  return {
    reasons: MERGE_REASONS.filter((reason) => reasons.has(reason)),
    checks,
  };
}

export function withWorkControls(
  reasons: readonly MergeReason[],
  controls: readonly string[],
  working: boolean,
): readonly MergeReason[] {
  return MERGE_REASONS.filter(
    (reason) =>
      reasons.includes(reason) ||
      controls.includes(reason) ||
      (working && reason === "jig-working"),
  );
}
