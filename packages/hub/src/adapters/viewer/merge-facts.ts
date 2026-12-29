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
  withWorkControls,
  type MergeReason,
} from "../../core/pull-readiness.ts";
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

const BLOCKERS: Partial<Record<MergeReason, Blocker>> = {
  approval: "review-needed",
  review: "review-needed",
  findings: "review-needed",
  "changes-requested": "review-needed",
  conflict: "conflict",
  "check-failed": "ci-failing",
  stop: "stopped",
  hold: "hold",
  "human-gate": "human-decision",
};

export const isLiveAttempt = ({ attempt }: WorkItem, nowMs: number): boolean =>
  attempt?.terminal === null && attempt.leaseExpiresAtMs > nowMs;

function workReasons(
  work: WorkItem,
  nowMs: number,
): readonly MergeReason[] | undefined {
  const { pullJudgment, attempt, controls } = work;
  if (!pullJudgment) return undefined;
  const working = isLiveAttempt(work, nowMs);
  const reasons =
    attempt?.terminal === null && !working
      ? [...pullJudgment.reasons, "evidence" as const]
      : pullJudgment.reasons;
  return withWorkControls(reasons, controls, working);
}

export function blockersOf(work: WorkItem, nowMs: number): readonly Blocker[] {
  const { item, controls } = work;
  const reasons = workReasons(work, nowMs);
  if (reasons && isOpenPull(item))
    return [...new Set(reasons.flatMap((reason) => BLOCKERS[reason] ?? []))];
  const open = isOpenPull(item);
  return [
    ...(controls.includes("stop") ? ["stopped" as const] : []),
    ...(controls.includes("hold") || work.holdLabel || work.holdPolicyInvalid
      ? ["hold" as const]
      : []),
    ...(open && inConflict(item) ? ["conflict" as const] : []),
    ...(open && item.ciStatus === "failed" ? ["ci-failing" as const] : []),
    ...(open && needsReview(item) ? ["review-needed" as const] : []),
  ];
}

export function readinessOf(
  work: WorkItem,
  nowMs: number,
): Readiness | undefined {
  const { item, controls } = work;
  if (!isOpenPull(item)) return undefined;
  if (work.pullJudgment?.unansweredSinceMs !== undefined) return "blocked";
  if (work.baseChanged) return "blocked";
  const reasons = workReasons(work, nowMs);
  if (reasons?.some((reason) => reason !== "evidence")) return "blocked";
  if (reasons?.length) return "checking";
  if (
    controls.length > 0 ||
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

const WAIT_WORDS: Record<MergeReason, string> = {
  evidence: "fresh facts from GitHub",
  draft: "the draft to be marked ready",
  checks: "checks to finish",
  "check-failed": "a failed check to be repaired",
  threads: "review threads to be resolved",
  findings: "the reviewer’s severe findings to be answered",
  approval: "an approval at this commit",
  review: "the reviewer to review this commit",
  conflict: "a conflict to be resolved",
  "changes-requested": "requested changes",
  "behind-base": "an update from the base branch",
  hold: "the hold to be lifted",
  stop: "the stop to be lifted",
  "human-gate": "a person’s decision",
  "jig-working": "Jig to finish its change",
};

const waitingFor = (reason: MergeReason) =>
  `Waiting for ${WAIT_WORDS[reason]}.`;

/** What a person has to do before the merge, whatever the checks say, or that
 * the Hub lacks the facts to know. The Inbox tells by these sentences whether a
 * pull request waits only for its base. */
export const personSentences = (
  work: WorkItem,
  nowMs: number,
): readonly string[] => {
  const reasons = workReasons(work, nowMs) ?? ["evidence"];
  return (["human-gate", "changes-requested", "evidence"] as const)
    .filter((reason) => reasons.includes(reason))
    .map(waitingFor);
};

export function mergeSentences(
  work: WorkItem,
  readiness: Readiness | undefined,
  nowMs: number,
): readonly string[] {
  if (!readiness) return [];
  const { item } = work;
  const reasons = workReasons(work, nowMs);
  if (reasons?.length) return reasons.map(waitingFor);
  const note = work.pullJudgment?.readyCheckNote;
  if (reasons && readiness === "ready") return note ? [note] : [];
  const threads = item.unresolvedThreadCount ?? 0;
  return [
    ...(item.isDraft ? ["Still a draft."] : []),
    ...(inConflict(item) ? ["In conflict with its base branch."] : []),
    ...(item.ciStatus === "failed" ? ["A check failed."] : []),
    ...(threads > 0 ? [`Unresolved review threads: ${threads}.`] : []),
    ...(needsReview(item) ? ["Needs a review."] : []),
    ...(readiness === "checking"
      ? ["Jig has no current proof that it can be merged."]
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

/** The web address of each Jira site by its instance ID. */
export type IssueSites = Readonly<Record<string, string>>;

/** Where a person opens an item of GitHub, or an issue of a configured Jira
 * site by its key. No source reports a link. */
export function linkTo(
  workId: string,
  repoId: string,
  { issueKey }: Pick<SourceItemView, "issueKey">,
  sites: IssueSites = {},
): { readonly url?: string } {
  const [kind, source = "", , number] = workId.split(":");
  if (!sourceItemOf(workId)) return {};
  const site = Object.hasOwn(sites, source) ? sites[source] : undefined;
  if (site && issueKey)
    return { url: `${site}/browse/${encodeURIComponent(issueKey)}` };
  if (source !== "github.com") return {};
  const page = kind === "pull" ? "pull" : "issues";
  return { url: `https://github.com/${repoId}/${page}/${number}` };
}
