// Scope: per-item eligibility base gates (authority, controls, dependencies,
// decisions, red-base, baseSha, leases, stalled pickups, budget, pending offers
// and external exclusive targets) for the pure hub eligibility evaluator.
import { patienceKeyOf } from "./overlap.ts";
import { defaultExclusiveTargets, exclusiveTargetKey } from "./targets.ts";
import type {
  EligibleDutyOffer,
  RepoState,
  WaitingItem,
  WaitReason,
  WorkItemState,
} from "./types.ts";

export {
  dedupeExclusiveTargets,
  defaultExclusiveTargets,
  exclusiveTargetKey,
} from "./targets.ts";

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

/**
 * Whether an incoming evaluation `(incomingGeneration, incomingEvidenceRevision)`
 * is allowed to supersede `(currentGeneration, currentEvidenceRevision)`.
 */
export function isEvaluationCurrent(input: {
  readonly currentGeneration: number;
  readonly incomingGeneration: number;
  readonly currentEvidenceRevision: number;
  readonly incomingEvidenceRevision: number;
}): boolean {
  if (input.incomingGeneration < input.currentGeneration) return false;
  if (input.incomingEvidenceRevision < input.currentEvidenceRevision) {
    return false;
  }
  return !(
    input.incomingGeneration === input.currentGeneration &&
    input.incomingEvidenceRevision !== input.currentEvidenceRevision
  );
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

/** Effective evidence revision honoring a higher validated incoming revision. */
export function effectiveEvidenceRevisionOf(item: WorkItemState): number {
  return Math.max(
    item.evidenceRevision,
    item.incomingEvidenceRevision ?? item.evidenceRevision,
  );
}

/** Next monotonic evaluation generation (>= 1), never below a validated incoming generation. */
export function nextGenerationOf(item: WorkItemState): number {
  const nextFromCurrent =
    Math.max(0, Math.floor(item.evaluationGeneration)) + 1;
  const incoming =
    item.incomingEvaluationGeneration !== undefined
      ? Math.max(1, Math.floor(item.incomingEvaluationGeneration))
      : 1;
  return Math.max(nextFromCurrent, incoming);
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

export function resolvedPickupBaseSha(
  item: WorkItemState,
  repo: RepoState | undefined,
): string | null {
  if (item.target.targetKind !== "pickup") return null;
  const fromTarget = item.target.baseSha.trim();
  if (fromTarget.length > 0) return fromTarget;
  const fromRepo = repo?.defaultBranchSha?.trim() ?? "";
  return fromRepo.length > 0 ? fromRepo : null;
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

function isItemHoldActive(item: WorkItemState, nowMs: number): boolean {
  return (
    item.hold === true &&
    (item.holdUntilMs === undefined || item.holdUntilMs > nowMs)
  );
}

function appendHoldReason(
  reasons: WaitReason[],
  source: "repo" | "item",
  untilMs: number | undefined,
  deadline: number | null,
  nowMs: number,
): number | null {
  reasons.push({ code: "held", source, untilMs: untilMs ?? null });
  return minDeadline(deadline, untilMs, nowMs);
}

function stoppedByIdentity(
  item: WorkItemState,
  repo: RepoState | undefined,
): boolean {
  return (
    item.stableId !== undefined &&
    (repo?.stoppedStableIds ?? []).includes(item.stableId)
  );
}

function controlAndHoldReasons(
  item: WorkItemState,
  repo: RepoState | undefined,
  nowMs: number,
): { readonly reasons: WaitReason[]; readonly deadline: number | null } {
  const reasons: WaitReason[] = [];
  let deadline: number | null = null;
  if (repo?.stopped === true) reasons.push({ code: "stopped", scope: "repo" });
  if (item.stopped === true || stoppedByIdentity(item, repo)) {
    reasons.push({ code: "stopped", scope: "item" });
  }
  if (repo !== undefined && isRepoHoldActive(repo, nowMs)) {
    deadline = appendHoldReason(
      reasons,
      "repo",
      repo.holdUntilMs,
      deadline,
      nowMs,
    );
  }
  if (isItemHoldActive(item, nowMs)) {
    deadline = appendHoldReason(
      reasons,
      "item",
      item.holdUntilMs,
      deadline,
      nowMs,
    );
  }
  if (item.carriedHold === true) {
    reasons.push({ code: "held", source: "carried", untilMs: null });
  }
  return { reasons, deadline };
}

function canEmitDecisionDuty(
  item: WorkItemState,
  repo: RepoState | undefined,
  hasAuthorityBlocker: boolean,
  ctx: GateContext,
): boolean {
  if (
    hasAuthorityBlocker ||
    repo?.stopped === true ||
    item.stopped === true ||
    stoppedByIdentity(item, repo)
  )
    return false;
  return (
    ctx.hubUp &&
    ctx.fleetState === "running" &&
    item.questionAlreadyAsked !== true
  );
}

function pendingDecisionGate(
  item: WorkItemState,
  repo: RepoState | undefined,
  hasAuthorityBlocker: boolean,
  ctx: GateContext,
): { readonly reason?: WaitReason; readonly duty?: EligibleDutyOffer } {
  if (item.question === undefined || item.answer !== undefined) return {};
  const question = item.question;
  const reason: WaitReason = { code: "decision-pending", question };
  if (!canEmitDecisionDuty(item, repo, hasAuthorityBlocker, ctx)) {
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
      evidenceRevision: effectiveEvidenceRevisionOf(item),
      evaluationGeneration: nextGenerationOf(item),
      expiresAtMs: ctx.nowMs + ctx.offerTtlMs,
      reason: `human decision pending: ${question}`,
    },
  };
}

/** A dependency is satisfied only when at least one matching work item exists and every match is `done`. */
function activeBlockersOf(
  item: WorkItemState,
  repoItemsById: ReadonlyMap<string, readonly WorkItemState[]>,
): string[] {
  const open: string[] = [];
  for (const dep of item.blockedBy ?? []) {
    const matches =
      repoItemsById.get(dep) ?? repoItemsById.get(`${item.repo}#${dep}`);
    if (
      matches === undefined ||
      matches.length === 0 ||
      matches.some((m) => m.state !== "done")
    ) {
      open.push(dep);
    }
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

function isCurrentPendingOffer(item: WorkItemState, nowMs: number): boolean {
  const offer = item.pendingOffer;
  if (offer === undefined) return false;
  return (
    offer.evaluationGeneration === item.evaluationGeneration &&
    offer.evidenceRevision === effectiveEvidenceRevisionOf(item) &&
    offer.expiresAtMs > nowMs
  );
}

/** Collect execution-side future deadlines even when an earlier gate holds the item. */
function executionDeadlinesOf(
  item: WorkItemState,
  ctx: GateContext,
): number | null {
  let deadline: number | null = null;
  if (item.activeLease !== undefined) {
    const drain = item.activeLease.drainMarginMs ?? ctx.defaultDrainMarginMs;
    deadline = minDeadline(
      deadline,
      item.activeLease.expiresAtMs + drain,
      ctx.nowMs,
    );
  }
  if (
    isCurrentPendingOffer(item, ctx.nowMs) &&
    item.pendingOffer !== undefined
  ) {
    deadline = minDeadline(deadline, item.pendingOffer.expiresAtMs, ctx.nowMs);
  }
  if (item.actionKind === "pickup" && item.stall !== undefined) {
    deadline = minDeadline(
      deadline,
      item.stall.idleSinceMs + item.stall.stalledAfterMs,
      ctx.nowMs,
    );
  }
  return deadline;
}

function pickupStallAtMs(item: WorkItemState): number | null {
  if (item.actionKind !== "pickup" || item.stall === undefined) return null;
  return item.stall.idleSinceMs + item.stall.stalledAfterMs;
}

function evaluateTriggeredStallGate(
  item: WorkItemState,
  attempt: number,
  deadline: number | null,
  ctx: GateContext,
): GateOutcome | null {
  const stallAtMs = pickupStallAtMs(item);
  if (stallAtMs === null || ctx.nowMs < stallAtMs || item.stall?.retryAllowed)
    return null;
  const stallAttempt = Math.max(attempt, item.activeLease?.attempt ?? 1);
  const duty: EligibleDutyOffer | undefined =
    item.stall?.noticeAlreadySent === true
      ? undefined
      : {
          workId: item.workId,
          repo: item.repo,
          dutyKind: "notice",
          target: {
            dutyKind: "notice",
            noticeKey: `stalled-pickup:${item.workId}`,
            occurrenceId: `${item.workId}@${stallAttempt}:stalled`,
            itemId: item.itemId,
          },
          evidenceRevision: effectiveEvidenceRevisionOf(item),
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
    attempt: stallAttempt,
  };
}

function evaluatePendingStallGate(
  item: WorkItemState,
  attempt: number,
  deadline: number | null,
  ctx: GateContext,
): GateOutcome | null {
  const stallAtMs = pickupStallAtMs(item);
  if (stallAtMs === null || ctx.nowMs >= stallAtMs) return null;
  return {
    eligible: false,
    status: "waiting",
    reasons: [{ code: "stalled-waiting", stallAtMs }],
    nextDeadlineMs: minDeadline(deadline, stallAtMs, ctx.nowMs),
    attempt,
  };
}

function evaluateLeaseOrOfferGate(
  item: WorkItemState,
  attempt: number,
  deadline: number | null,
  ctx: GateContext,
): GateOutcome | null {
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
    isCurrentPendingOffer(item, ctx.nowMs) &&
    item.pendingOffer !== undefined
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

function evaluateBudgetOrExclusivityGate(
  item: WorkItemState,
  heldMap: ReadonlyMap<string, string>,
  attempt: number,
  deadline: number | null,
  nowMs: number,
): GateOutcome | null {
  // A stalled retry takes one unit and the claim it leads to needs one more.
  const stallAtMs = pickupStallAtMs(item);
  const retryDue =
    item.stall?.retryAllowed === true &&
    stallAtMs !== null &&
    nowMs >= stallAtMs;
  const needed = retryDue ? 2 : 1;
  if (item.remainingAttempts !== undefined && item.remainingAttempts < needed) {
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
  return null;
}

function evaluateReadyExecutionGates(
  item: WorkItemState,
  heldMap: ReadonlyMap<string, string>,
  attempt: number,
  deadline: number | null,
  ctx: GateContext,
): GateOutcome {
  if (item.alreadyApplied === true) {
    return {
      eligible: false,
      status: "active",
      reasons: [{ code: "already-applied" }],
      nextDeadlineMs: deadline,
      attempt,
    };
  }
  // Already-stalled pickups take precedence over live leases; future stall timers defer to an active lease.
  const activeOutcome =
    evaluateTriggeredStallGate(item, attempt, deadline, ctx) ??
    evaluateLeaseOrOfferGate(item, attempt, deadline, ctx) ??
    evaluatePendingStallGate(item, attempt, deadline, ctx) ??
    evaluateBudgetOrExclusivityGate(
      item,
      heldMap,
      attempt,
      deadline,
      ctx.nowMs,
    );
  if (activeOutcome !== null) return activeOutcome;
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

function pickupPreconditionReasons(
  item: WorkItemState,
  repo: RepoState | undefined,
): WaitReason[] {
  if (item.actionKind !== "pickup") return [];
  const reasons: WaitReason[] = item.notForPickup
    ? [{ code: "not-for-pickup", ...item.notForPickup }]
    : [];
  if (repo?.redBase === true && !isExpeditedPickup(item, repo)) {
    reasons.push({ code: "red-base" });
  }
  if (
    item.target.targetKind === "pickup" &&
    resolvedPickupBaseSha(item, repo) === null
  ) {
    reasons.push({ code: "missing-base-sha" });
  }
  return reasons;
}

function collectPreExecutionReasons(
  item: WorkItemState,
  repo: RepoState | undefined,
  repoItemsById: ReadonlyMap<string, readonly WorkItemState[]>,
  auth: readonly WaitReason[],
  ctrlReasons: readonly WaitReason[],
  decisionReason: WaitReason | undefined,
  ctx: GateContext,
): WaitReason[] {
  const blockers = activeBlockersOf(item, repoItemsById);
  const reasons: WaitReason[] = [...auth, ...ctrlReasons];
  if (decisionReason !== undefined) reasons.push(decisionReason);
  if (blockers.length > 0)
    reasons.push({ code: "blocked-by", blockerIds: blockers });
  reasons.push(...pickupPreconditionReasons(item, repo));
  reasons.push(...availabilityReasons(item, ctx));
  return reasons;
}

function shortCircuitGateOutcome(
  item: WorkItemState,
  attempt: number,
): GateOutcome | null {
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
  return null;
}

/** Evaluate all per-item base gates before ranking, batching and overlap. */
export function evaluateBaseGates(
  item: WorkItemState,
  repo: RepoState | undefined,
  repoItemsById: ReadonlyMap<string, readonly WorkItemState[]>,
  heldMap: ReadonlyMap<string, string>,
  ctx: GateContext,
): GateOutcome {
  const attempt = Math.max(1, item.attempt ?? 1);
  const terminal = shortCircuitGateOutcome(item, attempt);
  if (terminal !== null) return terminal;

  const auth = authorityReasons(item, repo);
  const ctrl = controlAndHoldReasons(item, repo, ctx.nowMs);
  const combinedDeadline = minDeadline(
    ctrl.deadline,
    executionDeadlinesOf(item, ctx),
    ctx.nowMs,
  );
  const decision = pendingDecisionGate(item, repo, auth.length > 0, ctx);
  const reasons = collectPreExecutionReasons(
    item,
    repo,
    repoItemsById,
    auth,
    ctrl.reasons,
    decision.reason,
    ctx,
  );

  if (item.state !== "ready") {
    const waitingOnly = reasons.length === 0;
    return {
      eligible: false,
      status: waitingOnly ? "waiting" : "blocked",
      reasons: waitingOnly
        ? [{ code: "not-ready", sourceState: item.state }]
        : reasons,
      nextDeadlineMs: combinedDeadline,
      duty: decision.duty,
      attempt,
    };
  }
  if (reasons.length > 0) {
    return {
      eligible: false,
      status: "blocked",
      reasons,
      nextDeadlineMs: combinedDeadline,
      duty: decision.duty,
      attempt,
    };
  }
  return evaluateReadyExecutionGates(
    item,
    heldMap,
    attempt,
    combinedDeadline,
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
    const sha = repo.defaultBranchSha?.trim() ?? "";
    if (
      !repo.enrolled ||
      !repo.coordinatorGranted ||
      paused ||
      repo.stopped === true ||
      repo.redBase !== true ||
      repo.redBaseCheckActive === true ||
      sha.length === 0
    ) {
      continue;
    }
    duties.push({
      workId: `${repo.repo}#red-base:${sha.slice(0, 12)}`,
      repo: repo.repo,
      dutyKind: "red-base-check",
      target: {
        dutyKind: "red-base-check",
        defaultBranchSha: sha,
      },
      evidenceRevision: 1,
      evaluationGeneration: 1,
      expiresAtMs: ctx.nowMs + ctx.offerTtlMs,
      reason: "default branch checks are red",
    });
  }
  return duties;
}
