// Scope: per-item eligibility base gates (authority, controls, dependencies,
// decisions, red-base, leases, stalled pickups, budget, pending offers and
// external exclusive targets) for the pure hub eligibility evaluator.
import { isEvaluationCurrent } from "./affected.ts";
import { patienceKeyOf } from "./overlap.ts";
import type {
  EligibleDutyOffer,
  ExclusiveTargetSpec,
  RepoState,
  WaitingItem,
  WaitReason,
  WorkItemState,
} from "./types.ts";

export interface GateContext {
  readonly nowMs: number;
  readonly hubUp: boolean;
  readonly fleetState: "running" | "stopped";
  readonly offerTtlMs: number;
  readonly defaultDrainMarginMs: number;
}

export interface GateOutcome {
  readonly eligible: boolean;
  readonly status: WaitingItem["status"];
  readonly reasons: WaitReason[];
  readonly nextDeadlineMs: number | null;
  readonly duty?: EligibleDutyOffer | undefined;
  readonly attempt: number;
}

/** Canonical key matching `targetKey` in `packages/hub/src/storage/work.ts`. */
export function exclusiveTargetKey(target: ExclusiveTargetSpec): string {
  if (target.kind === "branch") {
    return `branch:${JSON.stringify([
      target.sourceInstanceId,
      target.repositoryId,
      target.ref,
    ])}`;
  }
  return `tracker-assignment:${JSON.stringify([
    target.workspaceId,
    target.itemId,
  ])}`;
}

export function minDeadline(
  current: number | null,
  candidate: number | null | undefined,
  nowMs: number,
): number | null {
  if (
    candidate === null ||
    candidate === undefined ||
    !Number.isFinite(candidate) ||
    candidate <= nowMs
  ) {
    return current;
  }
  return current === null ? candidate : Math.min(current, candidate);
}

export function nextGenerationOf(item: WorkItemState): number {
  return Math.max(0, Math.floor(item.evaluationGeneration)) + 1;
}

export function isRepoHoldActive(repo: RepoState, nowMs: number): boolean {
  if (repo.hold !== true) return false;
  return repo.holdUntilMs === undefined || repo.holdUntilMs > nowMs;
}

export function isExpeditedPickup(
  item: WorkItemState,
  repo: RepoState,
): boolean {
  const expedite = repo.overlap?.expedite ?? ["urgent"];
  return expedite.includes(patienceKeyOf(item.priority));
}

export function defaultExclusiveTargets(
  item: WorkItemState,
): readonly ExclusiveTargetSpec[] {
  if (item.exclusiveTargets !== undefined) return item.exclusiveTargets;
  if (item.target.targetKind === "pickup") {
    const subjects = item.target.subjects ?? [item.target.itemId];
    return subjects.map((subjectId) => ({
      kind: "tracker-assignment" as const,
      sourceInstanceId: item.repo,
      workspaceId: item.repo,
      itemId: subjectId,
    }));
  }
  if (item.target.targetKind === "pr-branch") {
    const ref = item.target.branch.startsWith("refs/heads/")
      ? item.target.branch
      : `refs/heads/${item.target.branch}`;
    return [
      {
        kind: "branch" as const,
        sourceInstanceId: item.repo,
        repositoryId: item.repo,
        ref,
      },
    ];
  }
  return [];
}

export function dedupeExclusiveTargets(
  targets: readonly ExclusiveTargetSpec[],
): ExclusiveTargetSpec[] {
  const seen = new Set<string>();
  const out: ExclusiveTargetSpec[] = [];
  for (const target of targets) {
    const key = exclusiveTargetKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

function isStaleEvaluation(item: WorkItemState): boolean {
  const incomingGen = item.incomingEvaluationGeneration;
  const incomingRev = item.incomingEvidenceRevision;
  if (incomingGen === undefined && incomingRev === undefined) return false;
  return !isEvaluationCurrent({
    currentGeneration: item.evaluationGeneration,
    incomingGeneration: incomingGen ?? item.evaluationGeneration,
    currentEvidenceRevision: item.evidenceRevision,
    incomingEvidenceRevision: incomingRev ?? item.evidenceRevision,
  });
}

function authorityReasons(
  item: WorkItemState,
  repo: RepoState | undefined,
): WaitReason[] {
  const reasons: WaitReason[] = [];
  if (repo === undefined || !repo.enrolled) {
    reasons.push({ code: "not-enrolled" });
  } else {
    if (!repo.coordinatorGranted) reasons.push({ code: "not-granted" });
    const writers = repo.unfencedPriorWriters ?? [];
    const unsettled = repo.unsettledInheritedEffects ?? [];
    if (writers.length > 0 || unsettled.length > 0) {
      reasons.push({
        code: "target-paused",
        writers,
        unsettledEffects: unsettled,
      });
    }
  }
  if (item.hasUncertainEffect === true) {
    reasons.push({ code: "uncertain-effect" });
  }
  return reasons;
}

function controlAndHoldReasons(
  item: WorkItemState,
  repo: RepoState | undefined,
  nowMs: number,
): { readonly reasons: WaitReason[]; readonly deadline: number | null } {
  const reasons: WaitReason[] = [];
  let deadline: number | null = null;
  if (repo?.stopped === true) reasons.push({ code: "stopped", scope: "repo" });
  if (item.stopped === true) reasons.push({ code: "stopped", scope: "item" });
  if (repo !== undefined && isRepoHoldActive(repo, nowMs)) {
    reasons.push({
      code: "held",
      source: "repo",
      untilMs: repo.holdUntilMs ?? null,
    });
    deadline = minDeadline(deadline, repo.holdUntilMs, nowMs);
  }
  if (
    item.hold === true &&
    (item.holdUntilMs === undefined || item.holdUntilMs > nowMs)
  ) {
    reasons.push({
      code: "held",
      source: "item",
      untilMs: item.holdUntilMs ?? null,
    });
    deadline = minDeadline(deadline, item.holdUntilMs, nowMs);
  }
  if (item.carriedHold === true) {
    reasons.push({ code: "held", source: "carried", untilMs: null });
  }
  return { reasons, deadline };
}

function pendingDecisionGate(
  item: WorkItemState,
  hasAuthorityBlocker: boolean,
  ctx: GateContext,
): { readonly reason?: WaitReason; readonly duty?: EligibleDutyOffer } {
  if (item.question === undefined || item.answer !== undefined) return {};
  const question = item.question;
  const reason: WaitReason = { code: "decision-pending", question };
  if (
    hasAuthorityBlocker ||
    !ctx.hubUp ||
    ctx.fleetState !== "running" ||
    item.questionAlreadyAsked === true
  ) {
    return { reason };
  }
  return {
    reason,
    duty: {
      workId: item.workId,
      repo: item.repo,
      dutyKind: "notice",
      target: {
        dutyKind: "notice",
        noticeKey: `decision:${item.workId}`,
        occurrenceId: `${item.workId}?${question}`,
        itemId: item.itemId,
      },
      evidenceRevision: item.evidenceRevision,
      evaluationGeneration: nextGenerationOf(item),
      expiresAtMs: ctx.nowMs + ctx.offerTtlMs,
      reason: `human decision pending: ${question}`,
    },
  };
}

function activeBlockersOf(
  item: WorkItemState,
  repoItemsById: ReadonlyMap<string, WorkItemState>,
): string[] {
  const open: string[] = [];
  for (const dep of item.blockedBy ?? []) {
    const found =
      repoItemsById.get(dep) ?? repoItemsById.get(`${item.repo}#${dep}`);
    if (found?.state !== "done") open.push(dep);
  }
  return open;
}

function availabilityReasons(
  item: WorkItemState,
  ctx: GateContext,
): WaitReason[] {
  if (item.state !== "ready") return [];
  if (!ctx.hubUp) return [{ code: "hub-down" }];
  if (ctx.fleetState === "stopped") return [{ code: "fleet-stopped" }];
  return [];
}

function evaluateStallGate(
  item: WorkItemState,
  attempt: number,
  deadline: number | null,
  ctx: GateContext,
): GateOutcome | null {
  if (item.actionKind !== "pickup" || item.stall === undefined) return null;
  const stallAtMs = item.stall.idleSinceMs + item.stall.stalledAfterMs;
  if (ctx.nowMs < stallAtMs) {
    return {
      eligible: false,
      status: "waiting",
      reasons: [{ code: "stalled-waiting", stallAtMs }],
      nextDeadlineMs: minDeadline(deadline, stallAtMs, ctx.nowMs),
      attempt,
    };
  }
  if (item.stall.retryAllowed) return null;
  const duty: EligibleDutyOffer | undefined =
    item.stall.noticeAlreadySent === true
      ? undefined
      : {
          workId: item.workId,
          repo: item.repo,
          dutyKind: "notice",
          target: {
            dutyKind: "notice",
            noticeKey: `stalled-pickup:${item.workId}`,
            occurrenceId: `${item.workId}@${attempt}:stalled`,
            itemId: item.itemId,
          },
          evidenceRevision: item.evidenceRevision,
          evaluationGeneration: nextGenerationOf(item),
          expiresAtMs: ctx.nowMs + ctx.offerTtlMs,
          reason: "claimed pickup stalled past stalledAfterMs without retry",
        };
  return {
    eligible: false,
    status: "blocked",
    reasons: [{ code: "stalled-notice-pending" }],
    nextDeadlineMs: deadline,
    duty,
    attempt,
  };
}

function evaluateLeaseOrOfferGate(
  item: WorkItemState,
  attempt: number,
  deadline: number | null,
  ctx: GateContext,
): GateOutcome | null {
  if (item.alreadyApplied === true) {
    return {
      eligible: false,
      status: "active",
      reasons: [{ code: "already-applied" }],
      nextDeadlineMs: deadline,
      attempt,
    };
  }
  if (item.activeLease !== undefined) {
    const drain = item.activeLease.drainMarginMs ?? ctx.defaultDrainMarginMs;
    const releaseAtMs = item.activeLease.expiresAtMs + drain;
    if (ctx.nowMs < releaseAtMs) {
      return {
        eligible: false,
        status: "active",
        reasons: [
          {
            code: "active-lease",
            attempt: item.activeLease.attempt,
            releaseAtMs,
          },
        ],
        nextDeadlineMs: minDeadline(deadline, releaseAtMs, ctx.nowMs),
        attempt: item.activeLease.attempt,
      };
    }
  }
  if (
    item.pendingOffer !== undefined &&
    item.pendingOffer.evaluationGeneration === item.evaluationGeneration &&
    item.pendingOffer.evidenceRevision === item.evidenceRevision &&
    item.pendingOffer.expiresAtMs > ctx.nowMs
  ) {
    return {
      eligible: false,
      status: "active",
      reasons: [
        {
          code: "pending-offer",
          offerId: item.pendingOffer.offerId,
          expiresAtMs: item.pendingOffer.expiresAtMs,
        },
      ],
      nextDeadlineMs: minDeadline(
        deadline,
        item.pendingOffer.expiresAtMs,
        ctx.nowMs,
      ),
      attempt,
    };
  }
  return null;
}

function evaluateReadyExecutionGates(
  item: WorkItemState,
  heldMap: ReadonlyMap<string, string>,
  attempt: number,
  deadline: number | null,
  ctx: GateContext,
): GateOutcome {
  const activeOutcome = evaluateLeaseOrOfferGate(item, attempt, deadline, ctx);
  if (activeOutcome !== null) return activeOutcome;
  const stallOutcome = evaluateStallGate(item, attempt, deadline, ctx);
  if (stallOutcome !== null) return stallOutcome;
  if (item.remainingAttempts !== undefined && item.remainingAttempts <= 0) {
    return {
      eligible: false,
      status: "blocked",
      reasons: [{ code: "budget-exhausted" }],
      nextDeadlineMs: deadline,
      attempt,
    };
  }
  for (const target of defaultExclusiveTargets(item)) {
    const holder = heldMap.get(exclusiveTargetKey(target));
    if (holder !== undefined && holder !== item.workId) {
      return {
        eligible: false,
        status: "blocked",
        reasons: [{ code: "exclusivity-held", holderWorkId: holder }],
        nextDeadlineMs: deadline,
        attempt,
      };
    }
  }
  return {
    eligible: true,
    status: "waiting",
    reasons: [],
    nextDeadlineMs: deadline,
    attempt:
      item.activeLease !== undefined
        ? Math.max(attempt, item.activeLease.attempt + 1)
        : attempt,
  };
}

/** Evaluate all per-item base gates before ranking, batching and overlap. */
export function evaluateBaseGates(
  item: WorkItemState,
  repo: RepoState | undefined,
  repoItemsById: ReadonlyMap<string, WorkItemState>,
  heldMap: ReadonlyMap<string, string>,
  ctx: GateContext,
): GateOutcome {
  const attempt = Math.max(1, item.attempt ?? 1);
  if (isStaleEvaluation(item)) {
    return {
      eligible: false,
      status: "blocked",
      reasons: [
        {
          code: "stale-evaluation",
          currentGeneration: item.evaluationGeneration,
          incomingGeneration:
            item.incomingEvaluationGeneration ?? item.evaluationGeneration,
        },
      ],
      nextDeadlineMs: null,
      attempt,
    };
  }
  if (item.state === "done") {
    return {
      eligible: false,
      status: "done",
      reasons: [{ code: "completed" }],
      nextDeadlineMs: null,
      attempt,
    };
  }

  const auth = authorityReasons(item, repo);
  const ctrl = controlAndHoldReasons(item, repo, ctx.nowMs);
  const decision = pendingDecisionGate(item, auth.length > 0, ctx);
  const blockers = activeBlockersOf(item, repoItemsById);
  const reasons: WaitReason[] = [...auth, ...ctrl.reasons];
  if (decision.reason !== undefined) reasons.push(decision.reason);
  if (blockers.length > 0)
    reasons.push({ code: "blocked-by", blockerIds: blockers });
  if (
    repo?.redBase === true &&
    item.actionKind === "pickup" &&
    !isExpeditedPickup(item, repo)
  ) {
    reasons.push({ code: "red-base" });
  }
  reasons.push(...availabilityReasons(item, ctx));

  if (item.state !== "ready") {
    return {
      eligible: false,
      status: reasons.length === 0 ? "waiting" : "blocked",
      reasons:
        reasons.length === 0
          ? [{ code: "not-ready", sourceState: item.state }]
          : reasons,
      nextDeadlineMs: ctrl.deadline,
      duty: decision.duty,
      attempt,
    };
  }
  if (reasons.length > 0) {
    return {
      eligible: false,
      status: "blocked",
      reasons,
      nextDeadlineMs: ctrl.deadline,
      duty: decision.duty,
      attempt,
    };
  }
  return evaluateReadyExecutionGates(
    item,
    heldMap,
    attempt,
    ctrl.deadline,
    ctx,
  );
}

/** Collect repository-level `red-base-check` owner duties when hub and fleet are up. */
export function collectRedBaseDuties(
  repos: readonly RepoState[],
  ctx: Pick<GateContext, "nowMs" | "hubUp" | "fleetState" | "offerTtlMs">,
): EligibleDutyOffer[] {
  if (!ctx.hubUp || ctx.fleetState !== "running") return [];
  const duties: EligibleDutyOffer[] = [];
  const sorted = [...repos].sort((a, b) =>
    a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0,
  );
  for (const repo of sorted) {
    const paused =
      (repo.unfencedPriorWriters?.length ?? 0) > 0 ||
      (repo.unsettledInheritedEffects?.length ?? 0) > 0;
    if (
      !repo.enrolled ||
      !repo.coordinatorGranted ||
      paused ||
      repo.stopped === true ||
      repo.redBase !== true ||
      repo.redBaseCheckActive === true ||
      repo.defaultBranchSha === undefined
    ) {
      continue;
    }
    duties.push({
      workId: `${repo.repo}#red-base:${repo.defaultBranchSha.slice(0, 12)}`,
      repo: repo.repo,
      dutyKind: "red-base-check",
      target: {
        dutyKind: "red-base-check",
        defaultBranchSha: repo.defaultBranchSha,
      },
      evidenceRevision: 1,
      evaluationGeneration: 1,
      expiresAtMs: ctx.nowMs + ctx.offerTtlMs,
      reason: "default branch checks are red",
    });
  }
  return duties;
}
