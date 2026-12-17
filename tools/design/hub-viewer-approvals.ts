import { isRecord } from "../../lib/record.ts";
import type { SemanticViolation } from "./hub-protocol-semantics.ts";

type Fields = Record<string, unknown>;

function consistentRequirement(approval: Fields) {
  const { jigReason, jigRequirement, humanHeadApproval } = approval;
  if (jigRequirement === "unknown") return true;
  if (jigRequirement === "none") return jigReason === "none";
  if (jigReason === "none" || jigReason === "unknown") return false;
  return jigRequirement === "satisfied"
    ? humanHeadApproval === "present"
    : humanHeadApproval === "missing";
}

function validWindow(approval: Fields, serverTime: number) {
  const { observedAtMs, expiresAtMs, forgeDecision } = approval;
  if (typeof observedAtMs !== "number" || observedAtMs > serverTime)
    return false;
  if (forgeDecision === "unavailable") return expiresAtMs === null;
  return (
    typeof expiresAtMs === "number" &&
    serverTime < expiresAtMs &&
    expiresAtMs <= observedAtMs + 600_000
  );
}

// The hub evaluates blockers. A viewer can reject contradictory projections
// without attempting to reconstruct the repository's rules.
function otherBlocker(row: Fields) {
  return (
    row.isDraft === true ||
    row.checking === true ||
    row.mergeReadiness === "checking" ||
    // A forge reports BLOCKED while it waits for required approval. That state
    // is not an independent blocker when the complete blocker inventory says
    // review is the sole outstanding condition.
    ["dirty", "behind", "unknown"].includes(String(row.mergeableState)) ||
    ["checking", "draft", "merged", "closed", "stopped"].includes(
      String(row.state),
    ) ||
    ["running", "queued", "failed", "cancelled"].includes(
      String(row.ciStatus),
    ) ||
    Number(row.unresolvedThreadCount) > 0 ||
    (Array.isArray(row.blockerKinds) &&
      row.blockerKinds.some((k) => k !== "review-needed"))
  );
}

function consistentWait(approval: Fields, row: Fields) {
  const { approvalWait, jigRequirement, forgeDecision } = approval;
  if (approvalWait === "unknown") return true;
  if (
    approval.coverage !== "complete" ||
    jigRequirement === "unknown" ||
    forgeDecision === "unavailable"
  )
    return false;
  const owed =
    jigRequirement === "pending" || forgeDecision === "review-required";
  if (approvalWait === "none") return !owed;
  if (!owed) return false;
  return (
    approvalWait !== "only-blocker" ||
    (approval.blockersComplete === true &&
      forgeDecision !== "changes-requested" &&
      !otherBlocker(row))
  );
}

function matchesRow(row: Fields, linked: boolean, serverTime: number) {
  const { approval, mergeTarget } = row;
  if (!isRecord(approval)) return true;
  const { target } = approval;
  if (
    !isRecord(target) ||
    target.repoId !== row.repoId ||
    target.prNumber !== row.prNumber ||
    !validWindow(approval, serverTime) ||
    !consistentRequirement(approval) ||
    !consistentWait(approval, row)
  )
    return false;
  if (linked) {
    if (
      target.forgeId !== row.forgeId ||
      target.repoId !== row.repoId ||
      target.pullId !== row.pullId ||
      target.prNumber !== row.prNumber ||
      target.headSha !== row.headSha ||
      target.baseSha !== row.baseSha ||
      target.baseRef !== row.baseRef ||
      target.evidenceRevision !== row.evidenceRevision
    )
      return false;
    // A linked-pull summary can show approval while the hub is still checking,
    // before it has a merge target. When one is present it is an additional
    // exact binding, not a prerequisite for displaying the approval.
    return (
      !isRecord(mergeTarget) ||
      Object.keys(target).every((key) => target[key] === mergeTarget[key])
    );
  }
  return (
    target.evidenceRevision === row.evidenceRevision &&
    (!isRecord(mergeTarget) ||
      Object.keys(mergeTarget).every((key) => target[key] === mergeTarget[key]))
  );
}

function hasHumanReview(events: unknown, head: unknown) {
  if (!Array.isArray(events)) return false;
  const reviews = events.filter(isRecord);
  const withdrawn = new Set(
    reviews
      .filter((e) => e.action === "dismissed" || e.action === "superseded")
      .map((e) => e.reviewId),
  );
  return reviews.some(
    (e) =>
      e.action === "approved" &&
      e.reviewerKind === "human" &&
      e.reviewedHeadSha === head &&
      !withdrawn.has(e.reviewId),
  );
}

function matchesHistory(row: unknown, history: unknown) {
  if (!isRecord(history)) return true;
  return (
    isRecord(row) &&
    isRecord(row.approval) &&
    isRecord(row.approval.target) &&
    row.approval.target.baseRef === history.baseRef &&
    (history.coverage !== "complete" ||
      row.approval.humanHeadApproval !== "present" ||
      hasHumanReview(history.events, row.approval.target.headSha)) &&
    (history.coverage !== "complete" ||
      row.approval.coverage === history.coverage) &&
    row.approval.forgeDecision === history.forgeDecision
  );
}

function matchesPulls(row: unknown, serverTime: number) {
  if (!isRecord(row)) return true;
  if (!matchesRow(row, false, serverTime)) return false;
  return (
    !Array.isArray(row.linkedPulls) ||
    row.linkedPulls.every(
      (pull) => isRecord(pull) && matchesRow(pull, true, serverTime),
    )
  );
}

export function checkViewerApprovals(
  payload: Fields,
  serverTime: number,
  out: SemanticViolation[],
): void {
  if (!matchesHistory(payload.row, payload.approvalHistory)) {
    out.push({
      rule: "viewer-approval-binding",
      message: "Approval history disagrees with the primary pull",
    });
  }
  for (const list of [
    payload.items,
    payload.rows,
    payload.updates,
    [payload.row],
  ]) {
    if (
      Array.isArray(list) &&
      !list.every((row) => matchesPulls(row, serverTime))
    ) {
      out.push({
        rule: "viewer-approval-binding",
        message:
          "Approval needs consistent pull identity, revision and fresh wait evidence",
      });
    }
  }
}
