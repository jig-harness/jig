// Scope: the kinds of managed work, one row each: the reply that proposes it,
// the files and fields its proposal carries, and the payload the harness
// makes of them. Every identity in a payload comes from the order.
import {
  type FollowupVerdictArtifactContent,
  isFollowupVerdict,
  isPrDraft,
  isReviewReply,
  isTrackerUpdate,
  type ReviewReplyArtifactContent,
} from "@jig/protocol/worker-files";
import type { ArtifactRules, Collected, ContentChecks } from "./artifacts.ts";
import type { Order, OrderName } from "./protocol.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";
import type { Proposal, ResultField } from "./result.ts";
import { outcomeProblem, replyProblem, type ReviewTargets } from "./review.ts";

interface OrderKind {
  /** The workflow's name in a handshake's reply. */
  readonly workflow: string;
  /** The reply that proposes this work. */
  readonly reply: string;
  readonly artifacts: ArtifactRules;
  /** What the agent reports besides its files and summary, described for it. */
  readonly fields: Readonly<Partial<Record<ResultField, string>>>;
}

const NOTES = { evidence: "any", "log-summary": "any" } as const;
const CHECKS_PASSED =
  "true when the checks you ran on the result passed, false when any failed or you ran none";

export const ORDER_KINDS: Readonly<Record<OrderName, OrderKind>> = {
  "pickup.execute": {
    workflow: "pickup",
    reply: "pickup.proposed",
    artifacts: {
      ...NOTES,
      patch: "one",
      "pr-draft": "one",
      "tracker-update": "at most one",
    },
    fields: { proposedBranch: "the name of the branch you propose" },
  },
  "conflict.resolve": {
    workflow: "conflict.resolve",
    reply: "conflict.proposed",
    artifacts: { ...NOTES, patch: "one" },
    fields: { checksPassed: CHECKS_PASSED },
  },
  "review.respond": {
    workflow: "review.respond",
    reply: "review.proposed",
    artifacts: {
      ...NOTES,
      patch: "at most one",
      "review-reply": "at most one",
    },
    fields: {
      threadOutcomes:
        "one entry for each assigned thread, in the assigned order: { threadId, threadRevision, disposition }, where disposition is fixed, replied, deferred, needs-human or rejected",
      summaryOutcomes:
        "one entry for each assigned summary finding, in the assigned order: { sourceKind, sourceId, sourceRevision, findingId, disposition }, where disposition is fixed, deferred or needs-human; an empty list when none is assigned",
    },
  },
  "ci.repair": {
    workflow: "ci.repair",
    reply: "ci.proposed",
    artifacts: { ...NOTES, patch: "at most one" },
    fields: {
      checksPassed: CHECKS_PASSED,
      unrelatedChecks:
        "the names of failed checks you found outside the pull request's change, in order; an empty list when every failed check belongs to the change",
    },
  },
  "followup.execute": {
    workflow: "followup.execute",
    reply: "followup.proposed",
    artifacts: {
      ...NOTES,
      "followup-verdict": "one",
      "tracker-update": "at most one",
    },
    fields: {},
  },
  "owner.duty": {
    workflow: "owner.duty",
    reply: "owner.duty.proposed",
    // No duty has a complete typed output contract yet, so no artifact is
    // advertised or accepted; an owner duty order is refused before this.
    artifacts: {},
    fields: {},
  },
};

export const isOrder = (message: { readonly kind: string }): message is Order =>
  Object.hasOwn(ORDER_KINDS, message.kind);

/** The structured files' closed schemas. */
export const CONTENT_CHECKS: ContentChecks = {
  "pr-draft": isPrDraft,
  "review-reply": isReviewReply,
  "followup-verdict": isFollowupVerdict,
  "tracker-update": isTrackerUpdate,
};

const unusable = (problem: string) =>
  refuse("proposal-mismatch", `the agent's result: ${problem}`);

type Own = Outcome<Readonly<Record<string, unknown>>>;
type Payload<K extends OrderName> = Extract<Order, { kind: K }>["payload"];

/** A review's outcomes and replies, when they answer exactly what was assigned. */
function reviewFields(
  order: Payload<"review.respond">,
  targets: ReviewTargets,
  proposal: Proposal,
  made: Collected,
): Own {
  const threads = proposal.threadOutcomes ?? [];
  const findings = proposal.summaryOutcomes ?? [];
  const replies = made.contents.flatMap(({ kind, value }) =>
    kind === "review-reply"
      ? (value as ReviewReplyArtifactContent).replies
      : [],
  );
  const problem =
    outcomeProblem(targets, threads, findings) ??
    replyProblem(targets, threads, replies);
  if (problem !== undefined) return unusable(problem);
  // Older dispatchers refuse "rejected" on review.proposed; fall back to "replied"
  // unless the dispatcher advertised support when starting this harness.
  const threadOutcomes =
    process.env.JIG_REVIEW_REJECTED === "1"
      ? threads
      : threads.map((one) =>
          one.disposition === "rejected"
            ? { ...one, disposition: "replied" as const }
            : one,
        );
  return ok({
    threadOutcomes,
    ...(order.reviewPage === undefined
      ? {}
      : { reviewPage: order.reviewPage, summaryOutcomes: findings }),
  });
}

const verdictsIn = (made: Collected) =>
  made.contents.flatMap(({ kind, value }) =>
    kind === "followup-verdict"
      ? [value as FollowupVerdictArtifactContent]
      : [],
  );

/** Why a verdict does not answer its order: it is about this merge, with each owed arm once and no other. */
export function verdictProblem(
  mergeSha: string,
  owed: readonly string[],
  made: Collected,
): string | undefined {
  const verdicts = verdictsIn(made);
  const arms = verdicts.flatMap((verdict) => verdict.settledArms);
  if (verdicts.some((verdict) => verdict.mergeSha !== mergeSha))
    return "its verdict is about another merge";
  if (
    new Set(arms.map((arm) => arm.armId)).size !== arms.length ||
    arms.some((arm) => !owed.includes(arm.armId))
  )
    return "its verdict names an arm twice, or one that is not owed";
  return arms.length === owed.length
    ? undefined
    : "its verdict omits an owed arm";
}

/** The arms a follow-up settled, as its verdict file says. */
function followupFields(
  order: Payload<"followup.execute">,
  made: Collected,
): Own {
  const problem = verdictProblem(order.mergeSha, order.owedArms, made);
  if (problem !== undefined) return unusable(problem);
  return ok({
    mergeSha: order.mergeSha,
    settledArms: verdictsIn(made)
      .flatMap((verdict) => verdict.settledArms)
      .filter((arm) => arm.status === "settled")
      .map((arm) => arm.armId),
  });
}

/** Why a repair without a patch does not answer its order: it leaves a failed
 * check that it does not name as outside the change. `failed` holds the order's
 * checks, where they are known. */
export function repairProblem(
  { unrelatedChecks = [] }: Proposal,
  made: Collected,
  failed?: readonly string[],
): string | undefined {
  if (made.refs.some(({ kind }) => kind === "patch")) return undefined;
  return unrelatedChecks.length > 0 &&
    (failed === undefined ||
      (failed.length === unrelatedChecks.length &&
        failed.every((name, index) => name === unrelatedChecks[index])))
    ? undefined
    : "it has no patch, and unrelatedChecks does not name every failed check";
}

function repairFields(
  { headSha, failedChecks }: Payload<"ci.repair">,
  proposal: Proposal,
  made: Collected,
): Own {
  const problem = repairProblem(proposal, made, failedChecks);
  if (problem !== undefined) return unusable(problem);
  return ok({
    expectedHeadSha: headSha,
    localChecksPassed: proposal.checksPassed,
    unrelatedChecks: proposal.unrelatedChecks ?? [],
  });
}

/** The fields only this kind of work has. */
function ownFields(
  order: Order,
  targets: ReviewTargets,
  proposal: Proposal,
  made: Collected,
): Own {
  switch (order.kind) {
    case "pickup.execute":
      return ok({ proposedBranch: proposal.proposedBranch });
    case "conflict.resolve":
      return ok({
        expectedHeadSha: order.payload.headSha,
        checksPassed: proposal.checksPassed,
      });
    case "review.respond":
      return reviewFields(order.payload, targets, proposal, made);
    case "ci.repair":
      return repairFields(order.payload, proposal, made);
    case "followup.execute":
      return followupFields(order.payload, made);
    case "owner.duty":
      return ok({ dutyKind: order.payload.dutyKind });
  }
}

/** The proposal's payload: the order's identities, the agent's decisions, and the files as the harness measured them. */
export function proposalPayload(
  order: Order,
  targets: ReviewTargets,
  proposal: Proposal,
  made: Collected,
  usage: unknown,
): Own {
  const own = ownFields(order, targets, proposal, made);
  if (!own.ok) return own;
  const patch = made.refs.find((ref) => ref.kind === "patch");
  return ok({
    workId: order.payload.workId,
    attempt: order.payload.attempt,
    evidenceRevision: order.payload.snapshot.evidenceRevision,
    ...own.value,
    ...(patch === undefined ? {} : { patchDigest: patch.digest }),
    artifacts: made.refs,
    usage,
    summary: proposal.summary,
  });
}
