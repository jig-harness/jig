// Scope: what a pull request's row says about merging it. Every answer follows
// from stored facts. The Hub calls a pull request ready only while a readiness
// that was recorded for this exact comparison lives, and otherwise says what
// is in the way or that it is still checking.
import type {
  LinkedPullSummary,
  ViewerMergeTarget,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import {
  type SourceItemView,
  sourceItemOf,
  type WorkItem,
  workIdOf,
} from "../../storage/index.ts";

type Readiness = NonNullable<ViewerRowUpdate["mergeReadiness"]>;
type Blocker = NonNullable<ViewerRowUpdate["blockerKinds"]>[number];
type Approval = NonNullable<ViewerRowUpdate["approval"]>;

/** How an item ended at its source, or undefined while it is open there. */
export function sourceEnd({
  kind,
  state,
  closedAtMs,
  workflow,
}: SourceItemView): "merged" | "closed" | undefined {
  if (kind === "pull")
    return state === "merged" || state === "closed" ? state : undefined;
  return state === "closed" ||
    closedAtMs !== null ||
    workflow === "done" ||
    workflow === "cancelled"
    ? "closed"
    : undefined;
}

export const isOpenPull = (item: SourceItemView): boolean =>
  item.kind === "pull" && sourceEnd(item) === undefined;

export const inConflict = ({ mergeableState }: SourceItemView): boolean =>
  mergeableState === "dirty";

const needsReview = ({ approval }: SourceItemView): boolean =>
  approval?.decision === "review-required" ||
  approval?.decision === "changes-requested";

export function blockersOf({ item, controls }: WorkItem): readonly Blocker[] {
  const open = isOpenPull(item);
  return [
    ...(controls.includes("stop") ? ["stopped" as const] : []),
    ...(controls.includes("hold") ? ["hold" as const] : []),
    ...(open && inConflict(item) ? ["conflict" as const] : []),
    ...(open && item.ciStatus === "failed" ? ["ci-failing" as const] : []),
    ...(open && needsReview(item) ? ["review-needed" as const] : []),
  ];
}

/** A hold stops Jig from working on a pull request, and a missing review is
 * the forge's to ask for. Neither makes the facts of the merge worse. */
export function readinessOf(
  { item, controls }: WorkItem,
  nowMs: number,
): Readiness | undefined {
  if (!isOpenPull(item)) return undefined;
  if (
    controls.includes("stop") ||
    item.isDraft ||
    inConflict(item) ||
    item.ciStatus === "failed" ||
    (item.unresolvedThreadCount ?? 0) > 0
  )
    return "blocked";
  return item.verification === "current" &&
    (item.readinessExpiresAtMs ?? 0) > nowMs
    ? "ready"
    : "checking";
}

export function mergeSentences(
  item: SourceItemView,
  readiness: Readiness | undefined,
): readonly string[] {
  if (!readiness) return [];
  const threads = item.unresolvedThreadCount ?? 0;
  return [
    ...(item.isDraft ? ["Still a draft."] : []),
    ...(inConflict(item) ? ["In conflict with its base branch."] : []),
    ...(item.ciStatus === "failed" ? ["A check failed."] : []),
    ...(threads > 0 ? [`Unresolved review threads: ${threads}.`] : []),
    ...(needsReview(item) ? ["Needs a review."] : []),
    ...(readiness === "checking"
      ? ["The Hub has no current proof that it can be merged."]
      : []),
  ];
}

/** The pull request and the exact comparison its facts are about, once every
 * part of that is known. */
export function mergeTargetOf(
  item: SourceItemView,
  repoId: string,
  evidenceRevision: number,
): ViewerMergeTarget | undefined {
  const { prNumber, headSha, baseSha, approval } = item;
  const [, forgeId] = (workIdOf(item) ?? "").split(":");
  if (!forgeId || !prNumber || !headSha || !baseSha || !approval)
    return undefined;
  return {
    forgeId,
    repoId,
    pullId: String(prNumber),
    prNumber,
    headSha,
    baseSha,
    baseRef: approval.baseRef,
    evidenceRevision,
  };
}

export function approvalFacts(
  { approval }: SourceItemView,
  target: ViewerMergeTarget | undefined,
): { approval?: Approval } {
  if (!approval || !target) return {};
  return {
    approval: {
      target,
      sourceRevision: approval.sourceRevision,
      observedAtMs: approval.observedAtMs,
      expiresAtMs: approval.expiresAtMs,
      coverage: approval.coverage,
      forgeDecision: approval.decision as Approval["forgeDecision"],
      // Nothing records yet what Jig itself asks for before a merge.
      jigRequirement: "unknown",
      jigReason: "unknown",
      humanHeadApproval: "unknown",
      blockersComplete: false,
      approvalWait: "unknown",
    },
  };
}

export function pullState(item: SourceItemView): LinkedPullSummary["state"] {
  const ended = sourceEnd(item);
  if (ended) return ended;
  return item.isDraft ? "draft" : "open";
}

/** Where a person opens an item of GitHub. No source reports a link. */
export function linkTo(
  workId: string,
  repoId: string,
): { readonly url?: string } {
  const [kind, source, , number] = workId.split(":");
  if (source !== "github.com" || !sourceItemOf(workId)) return {};
  const page = kind === "pull" ? "pull" : "issues";
  return { url: `https://github.com/${repoId}/${page}/${number}` };
}
