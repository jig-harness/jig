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

export interface MergePolicy {
  readonly revision: string | null;
  readonly requiredChecks: readonly string[];
  readonly reviewerApp: string | null;
  readonly holdLabels: readonly string[];
}

export interface PullCheck {
  readonly id: string;
  readonly name: string;
  readonly app: string | null;
  readonly required: boolean;
  readonly status: "pending" | "passed" | "failed";
  readonly startedAtMs: number;
}

export interface PullReadinessFacts {
  readonly policy: MergePolicy | null;
  readonly checks: readonly PullCheck[] | null;
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  readonly mergeState: string | null;
}

export interface PullJudgment {
  readonly reasons: readonly MergeReason[];
  readonly checks: "queued" | "failed" | "passed" | null;
}

function activeReviews(events: readonly Review[]) {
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
    : ["approval"];
}

function latestChecks(checks: readonly PullCheck[]) {
  const latest = new Map<string, PullCheck>();
  for (const check of checks) {
    const key = JSON.stringify([check.app, check.name]);
    const prior = latest.get(key);
    if (prior === undefined || prior.startedAtMs < check.startedAtMs) {
      latest.set(key, check);
    } else if (
      prior.startedAtMs === check.startedAtMs &&
      prior.id !== check.id
    ) {
      // GitHub timestamps can tie. An unordered pair can't certify a pass.
      latest.set(key, {
        ...check,
        required: prior.required || check.required,
        status: prior.status === check.status ? check.status : "pending",
      });
    }
  }
  return [...latest.values()];
}

function checkResult(facts: PullReadinessFacts): PullJudgment["checks"] {
  if (!facts.policy || !facts.checks) return null;
  const { requiredChecks, reviewerApp } = facts.policy;
  const current = latestChecks(facts.checks);
  const needed = current.filter(
    ({ required, name, app }) =>
      required ||
      requiredChecks.includes(name) ||
      (app !== null && app === reviewerApp),
  );
  if (needed.some(({ status }) => status === "failed")) return "failed";
  if (
    needed.some(({ status }) => status === "pending") ||
    requiredChecks.some(
      (name) => !needed.some((check) => check.name === name),
    ) ||
    (reviewerApp && !needed.some(({ app }) => app === reviewerApp))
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
  if (
    facts.policy?.holdLabels.some((label) => pull.pullLabels?.includes(label))
  )
    reasons.add("hold");
  // A clean merge state also covers forge rules whose required check hasn't
  // appeared in the rollup yet and rules this read cannot enumerate.
  if (!reasons.size && facts.mergeState !== "CLEAN") reasons.add("evidence");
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
