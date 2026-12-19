// Scope: top-level pure event-driven eligibility evaluator for the hosted hub.
// Takes typed source/work state, limits and explicit `nowMs` and returns
// deterministic eligible offers, owner duties, per-item wait reasons, updated
// overlap waits, updated turn state, and the next future deadline (`null` when
// nothing time-based is pending). No Bun, Node, storage or ambient clock access.
import {
  collectRedBaseDuties,
  dedupeExclusiveTargets,
  defaultExclusiveTargets,
  evaluateBaseGates,
  exclusiveTargetKey,
  type GateContext,
  isRepoHoldActive,
  minDeadline,
  nextGenerationOf,
} from "./gates.ts";
import {
  type CandidateDraft,
  type EligiblePickupEntry,
  evaluateRepoPickups,
} from "./pickup-pipeline.ts";
import { compareIds, inferLane } from "./ranking.ts";
import { orderAcrossRepositories } from "./turns.ts";
import type {
  EligibilityInput,
  EligibilityResult,
  EligibleDutyOffer,
  EligibleOffer,
  OverlapWait,
  RepoState,
  TurnState,
  WaitingItem,
  WaitReason,
  WorkItemState,
} from "./types.ts";

export { exclusiveTargetKey } from "./gates.ts";

const DEFAULT_OFFER_TTL_MS = 60_000;
const DEFAULT_DRAIN_MARGIN_MS = 60_000;

function indexItemsByRepo(
  sortedItems: readonly WorkItemState[],
): Map<string, Map<string, WorkItemState>> {
  const byRepo = new Map<string, Map<string, WorkItemState>>();
  for (const item of sortedItems) {
    let map = byRepo.get(item.repo);
    if (map === undefined) {
      map = new Map();
      byRepo.set(item.repo, map);
    }
    map.set(item.itemId, item);
    map.set(item.workId, item);
  }
  return byRepo;
}

function buildNonPickupDraft(
  item: WorkItemState,
  repo: RepoState,
  attempt: number,
): CandidateDraft {
  const lane = inferLane({
    workId: item.workId,
    repo: item.repo,
    itemId: item.itemId,
    priority: item.priority,
    labels: item.labels,
    lane: item.lane,
  });
  return {
    item,
    repo,
    attempt,
    lane: lane === "excluded" ? "unallocated" : lane,
    objective: item.objectiveId ?? null,
    overlapTier: 1,
    overlapCost: 0,
    patienceEndsMs: null,
    expedited: item.priority === 1,
    target: item.target,
    memberWorkIds: [item.workId],
    exclusiveTargets: dedupeExclusiveTargets(defaultExclusiveTargets(item)),
    reason: `${item.actionKind} ready`,
  };
}

function capacityWaitItem(
  draft: CandidateDraft,
  scope: "repo" | "global",
  nowMs: number,
): WaitingItem {
  const reasons: WaitReason[] = [];
  if (draft.overlapTier === 2) {
    reasons.push({
      code: "overlap-wait",
      cost: draft.overlapCost,
      patienceEndsAtMs: draft.patienceEndsMs,
    });
  }
  reasons.push({ code: "capacity-limit", scope });
  return {
    workId: draft.item.workId,
    repo: draft.repo.repo,
    status: "waiting",
    reasons,
    nextDeadlineMs: minDeadline(null, draft.patienceEndsMs, nowMs),
  };
}

function findConflictHolder(
  draft: CandidateDraft,
  claimedKeys: ReadonlyMap<string, string>,
): string | undefined {
  for (const target of draft.exclusiveTargets) {
    const holder = claimedKeys.get(exclusiveTargetKey(target));
    if (holder !== undefined) return holder;
  }
  return undefined;
}

function admitDrafts(
  orderedDrafts: readonly CandidateDraft[],
  heldMap: ReadonlyMap<string, string>,
  globalLimit: number | undefined,
  nowMs: number,
  offerTtlMs: number,
  waiting: WaitingItem[],
): EligibleOffer[] {
  const offers: EligibleOffer[] = [];
  const claimedKeys = new Map<string, string>(heldMap);
  const perRepoCount = new Map<string, number>();

  for (const draft of orderedDrafts) {
    const repoName = draft.repo.repo;
    const repoLimit = draft.repo.maxOffers;
    const repoUsed = perRepoCount.get(repoName) ?? 0;

    if (repoLimit !== undefined && repoUsed >= repoLimit) {
      waiting.push(capacityWaitItem(draft, "repo", nowMs));
      continue;
    }
    if (globalLimit !== undefined && offers.length >= globalLimit) {
      waiting.push(capacityWaitItem(draft, "global", nowMs));
      continue;
    }
    const holder = findConflictHolder(draft, claimedKeys);
    if (holder !== undefined) {
      waiting.push({
        workId: draft.item.workId,
        repo: repoName,
        status: "blocked",
        reasons: [{ code: "exclusivity-held", holderWorkId: holder }],
        nextDeadlineMs: null,
      });
      continue;
    }

    for (const target of draft.exclusiveTargets) {
      claimedKeys.set(exclusiveTargetKey(target), draft.item.workId);
    }
    perRepoCount.set(repoName, repoUsed + 1);
    offers.push({
      workId: draft.item.workId,
      repo: repoName,
      actionKind: draft.item.actionKind,
      target: draft.target,
      evidenceRevision: draft.item.evidenceRevision,
      evaluationGeneration: nextGenerationOf(draft.item),
      expiresAtMs: nowMs + offerTtlMs,
      attempt: draft.attempt,
      memberWorkIds: draft.memberWorkIds,
      exclusiveTargets: draft.exclusiveTargets,
      lane: draft.lane,
      objective: draft.objective,
      overlapTier: draft.overlapTier,
      overlapCost: draft.overlapCost,
      expedited: draft.expedited,
      reason: draft.reason,
    });
  }
  return offers;
}

function computeNextDeadline(input: {
  readonly hubUp: boolean;
  readonly nowMs: number;
  readonly offers: readonly EligibleOffer[];
  readonly duties: readonly EligibleDutyOffer[];
  readonly waiting: readonly WaitingItem[];
  readonly repos: readonly RepoState[];
}): number | null {
  if (!input.hubUp) return null;
  let next: number | null = null;
  for (const offer of input.offers) {
    next = minDeadline(next, offer.expiresAtMs, input.nowMs);
  }
  for (const duty of input.duties) {
    next = minDeadline(next, duty.expiresAtMs, input.nowMs);
  }
  for (const item of input.waiting) {
    next = minDeadline(next, item.nextDeadlineMs, input.nowMs);
  }
  for (const repo of input.repos) {
    if (isRepoHoldActive(repo, input.nowMs)) {
      next = minDeadline(next, repo.holdUntilMs, input.nowMs);
    }
  }
  return next;
}

function buildNextTurnState(
  previous: TurnState | undefined,
  offers: readonly EligibleOffer[],
): TurnState {
  const repoLaunchCount: Record<string, number> = {
    ...(previous?.repoLaunchCount ?? {}),
  };
  for (const offer of offers) {
    repoLaunchCount[offer.repo] = (repoLaunchCount[offer.repo] ?? 0) + 1;
  }
  const prevIndex = previous?.turnIndex ?? 0;
  return {
    turnIndex: offers.length > 0 ? prevIndex + 1 : prevIndex,
    repoLaunchCount,
  };
}

function collectEligibleDrafts(
  sortedItems: readonly WorkItemState[],
  repoByName: ReadonlyMap<string, RepoState>,
  repoItemsMap: ReadonlyMap<string, Map<string, WorkItemState>>,
  heldMap: ReadonlyMap<string, string>,
  existingWaits: Readonly<Record<string, OverlapWait>>,
  gateCtx: GateContext,
  duties: EligibleDutyOffer[],
  waiting: WaitingItem[],
  nextWaits: Record<string, OverlapWait>,
): CandidateDraft[] {
  const pickupsByRepo = new Map<string, EligiblePickupEntry[]>();
  const nonPickups: CandidateDraft[] = [];

  for (const item of sortedItems) {
    const repo = repoByName.get(item.repo);
    const repoMap =
      repoItemsMap.get(item.repo) ?? new Map<string, WorkItemState>();
    const gate = evaluateBaseGates(item, repo, repoMap, heldMap, gateCtx);
    if (gate.duty !== undefined) duties.push(gate.duty);
    if (!gate.eligible || repo === undefined) {
      waiting.push({
        workId: item.workId,
        repo: item.repo,
        status: gate.status,
        reasons: gate.reasons,
        nextDeadlineMs: gate.nextDeadlineMs,
      });
      continue;
    }
    if (item.actionKind === "pickup") {
      const list = pickupsByRepo.get(item.repo) ?? [];
      list.push({ item, attempt: gate.attempt });
      pickupsByRepo.set(item.repo, list);
    } else {
      nonPickups.push(buildNonPickupDraft(item, repo, gate.attempt));
    }
  }

  const pickupDrafts: CandidateDraft[] = [];
  const repoNames = [...pickupsByRepo.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const repoName of repoNames) {
    const repo = repoByName.get(repoName);
    const list = pickupsByRepo.get(repoName);
    if (repo === undefined || list === undefined) continue;
    pickupDrafts.push(
      ...evaluateRepoPickups(
        repo,
        list,
        existingWaits,
        gateCtx.nowMs,
        nextWaits,
        waiting,
      ),
    );
  }
  return [...nonPickups, ...pickupDrafts];
}

/**
 * Pure event-driven eligibility evaluator.
 *
 * Given typed source/work state, repository policies/limits and an explicit
 * `nowMs`, deterministically computes eligible offers, due owner duties,
 * per-item wait reasons, updated overlap waits, updated turn state, and the
 * earliest future deadline (`null` when nothing time-based is pending).
 */
export function evaluateEligibility(
  input: EligibilityInput,
): EligibilityResult {
  const gateCtx: GateContext = {
    nowMs: input.nowMs,
    hubUp: input.hubUp ?? true,
    fleetState: input.fleetState ?? "running",
    offerTtlMs: input.limits?.offerTtlMs ?? DEFAULT_OFFER_TTL_MS,
    defaultDrainMarginMs:
      input.limits?.defaultDrainMarginMs ?? DEFAULT_DRAIN_MARGIN_MS,
  };
  const repoByName = new Map(input.repos.map((r) => [r.repo, r]));
  const sortedItems = [...input.items].sort(
    (a, b) =>
      (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) ||
      compareIds(a.itemId, b.itemId) ||
      (a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0),
  );
  const heldMap = new Map(
    (input.heldTargets ?? []).map((h) => [
      exclusiveTargetKey(h.target),
      h.holderWorkId,
    ]),
  );

  const duties = collectRedBaseDuties(input.repos, gateCtx);
  const waiting: WaitingItem[] = [];
  const nextWaits: Record<string, OverlapWait> = {};

  const allDrafts = collectEligibleDrafts(
    sortedItems,
    repoByName,
    indexItemsByRepo(sortedItems),
    heldMap,
    input.overlapWaits ?? {},
    gateCtx,
    duties,
    waiting,
    nextWaits,
  );

  const repoWeights: Record<string, number> = {};
  for (const repo of input.repos) {
    if (repo.turnWeight !== undefined) repoWeights[repo.repo] = repo.turnWeight;
  }
  const turned = orderAcrossRepositories({
    offers: allDrafts.map((draft) => ({
      workId: draft.item.workId,
      repo: draft.repo.repo,
      actionKind: draft.item.actionKind,
      lane: draft.lane,
      memberCount: draft.memberWorkIds.length,
      expedited: draft.expedited,
      draft,
    })),
    repoOrder: input.repos.map((r) => r.repo),
    repoWeights,
    turnState: input.turnState,
    hostRanking: input.hostRanking,
  });

  const offers = admitDrafts(
    turned.ordered.map((entry) => entry.draft),
    heldMap,
    input.limits?.maxOffers,
    gateCtx.nowMs,
    gateCtx.offerTtlMs,
    waiting,
  );

  waiting.sort(
    (a, b) =>
      (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) ||
      (a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0),
  );
  duties.sort(
    (a, b) =>
      (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) ||
      (a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0) ||
      (a.dutyKind < b.dutyKind ? -1 : a.dutyKind > b.dutyKind ? 1 : 0),
  );

  return {
    evaluatedAtMs: gateCtx.nowMs,
    offers,
    duties,
    waiting,
    nextWaits,
    nextTurnState: buildNextTurnState(input.turnState, offers),
    nextDeadlineMs: computeNextDeadline({
      hubUp: gateCtx.hubUp,
      nowMs: gateCtx.nowMs,
      offers,
      duties,
      waiting,
      repos: input.repos,
    }),
  };
}
