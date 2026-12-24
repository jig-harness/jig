// Scope: top-level pure event-driven eligibility evaluator for the hosted hub.
// Takes typed source/work state, limits and explicit `nowMs` and returns
// deterministic eligible offers, owner duties, per-item wait reasons, updated
// overlap waits, updated turn state, and the next future deadline (`null` when
// nothing time-based is pending). No Bun, Node, storage or ambient clock access.
import {
  collectRedBaseDuties,
  dedupeExclusiveTargets,
  defaultExclusiveTargets,
  effectiveEvidenceRevisionOf,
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
import { serialPickupHold } from "./overlap.ts";
import { compareIds, inferLane } from "./ranking.ts";
import { UNKNOWN_FOOTPRINT } from "./types.ts";
import {
  type HostTurnWithheld,
  orderAcrossRepositories,
  type TurnOffer,
} from "./turns.ts";
import type {
  EligibilityInput,
  EligibilityResult,
  EligibleDutyOffer,
  EligibleOffer,
  InFlightWork,
  OverlapWait,
  RankingPolicy,
  RepoState,
  TurnState,
  WaitingItem,
  WaitReason,
  WorkItemState,
} from "./types.ts";

export { exclusiveTargetKey } from "./targets.ts";

const DEFAULT_OFFER_TTL_MS = 60_000;
const DEFAULT_DRAIN_MARGIN_MS = 60_000;

function indexItemsByRepo(
  sortedItems: readonly WorkItemState[],
): Map<string, Map<string, WorkItemState[]>> {
  const byRepo = new Map<string, Map<string, WorkItemState[]>>();
  const pushKey = (
    map: Map<string, WorkItemState[]>,
    key: string,
    item: WorkItemState,
  ) => {
    const list = map.get(key) ?? [];
    list.push(item);
    map.set(key, list);
  };
  for (const item of sortedItems) {
    let map = byRepo.get(item.repo);
    if (map === undefined) {
      map = new Map();
      byRepo.set(item.repo, map);
    }
    pushKey(map, item.itemId, item);
    if (item.workId !== item.itemId) pushKey(map, item.workId, item);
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
    promotesAtMs: null,
    boundPath: null,
    boundPaths: [],
    expedited: item.priority === 1,
    target: item.target,
    memberWorkIds: [item.workId],
    memberItemIds: [item.itemId],
    footprint: item.footprint ?? UNKNOWN_FOOTPRINT,
    exclusiveTargets: dedupeExclusiveTargets(defaultExclusiveTargets(item)),
    reason: `${item.actionKind} ready`,
  };
}

function capacityWaitReasons(
  draft: CandidateDraft,
  scope: "repo" | "global",
  nowMs: number,
): { readonly reasons: WaitReason[]; readonly nextDeadlineMs: number | null } {
  const reasons: WaitReason[] = [];
  let deadline: number | null = null;
  if (draft.overlapTier === 2) {
    reasons.push({
      code: "overlap-wait",
      cost: draft.overlapCost,
      patienceEndsAtMs: draft.patienceEndsMs,
    });
    deadline = minDeadline(deadline, draft.patienceEndsMs, nowMs);
  } else if (draft.overlapTier === 3 && draft.promotesAtMs !== null) {
    reasons.push({
      code: "overlap-bound",
      boundPath: draft.boundPath ?? "",
      boundPaths: draft.boundPaths,
      cost: draft.overlapCost,
      promotesAtMs: draft.promotesAtMs,
    });
    deadline = minDeadline(deadline, draft.promotesAtMs, nowMs);
  }
  reasons.push({ code: "capacity-limit", scope });
  return { reasons, nextDeadlineMs: deadline };
}

function pushDraftWait(
  waiting: WaitingItem[],
  draft: CandidateDraft,
  status: WaitingItem["status"],
  reasons: readonly WaitReason[],
  nextDeadlineMs: number | null,
): void {
  for (const workId of draft.memberWorkIds) {
    waiting.push({
      workId,
      repo: draft.repo.repo,
      status,
      reasons,
      nextDeadlineMs,
    });
  }
}

function findConflictHolder(
  draft: CandidateDraft,
  claimedKeys: ReadonlyMap<string, string>,
): string | undefined {
  const ownIds = new Set(draft.memberWorkIds);
  for (const target of draft.exclusiveTargets) {
    const holder = claimedKeys.get(exclusiveTargetKey(target));
    if (holder !== undefined && !ownIds.has(holder)) return holder;
  }
  return undefined;
}

function recordHostWithheld(
  withheld: readonly HostTurnWithheld<
    TurnOffer & { readonly draft: CandidateDraft }
  >[],
  waiting: WaitingItem[],
): void {
  for (const entry of withheld) {
    const reason: WaitReason =
      entry.code === "lane-paused"
        ? {
            code: "lane-paused",
            lane: entry.lane as Exclude<typeof entry.lane, "unallocated">,
          }
        : { code: "unallocated-held", detail: entry.detail };
    pushDraftWait(waiting, entry.offer.draft, "blocked", [reason], null);
  }
}

function tryBlockDraftAdmission(
  draft: CandidateDraft,
  repoUsed: number,
  admittedTotal: number,
  globalLimit: number | undefined,
  claimedKeys: ReadonlyMap<string, string>,
  nowMs: number,
  waiting: WaitingItem[],
): boolean {
  const repoLimit = draft.repo.maxOffers;
  if (repoLimit !== undefined && repoUsed >= repoLimit) {
    const cap = capacityWaitReasons(draft, "repo", nowMs);
    pushDraftWait(waiting, draft, "waiting", cap.reasons, cap.nextDeadlineMs);
    return true;
  }
  if (globalLimit !== undefined && admittedTotal >= globalLimit) {
    const cap = capacityWaitReasons(draft, "global", nowMs);
    pushDraftWait(waiting, draft, "waiting", cap.reasons, cap.nextDeadlineMs);
    return true;
  }
  const holder = findConflictHolder(draft, claimedKeys);
  if (holder !== undefined) {
    pushDraftWait(
      waiting,
      draft,
      "blocked",
      [{ code: "exclusivity-held", holderWorkId: holder }],
      null,
    );
    return true;
  }
  return false;
}

function buildOfferFromDraft(
  draft: CandidateDraft,
  nowMs: number,
  offerTtlMs: number,
): EligibleOffer {
  return {
    workId: draft.item.workId,
    repo: draft.repo.repo,
    actionKind: draft.item.actionKind,
    target: draft.target,
    evidenceRevision: effectiveEvidenceRevisionOf(draft.item),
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
  };
}

function hasSerialAreas(draft: CandidateDraft): boolean {
  return (
    draft.item.actionKind === "pickup" &&
    (draft.repo.serializedAreas ?? []).length > 0
  );
}

function serialOccupant(draft: CandidateDraft): InFlightWork {
  return {
    kind: "pickup",
    ref: draft.item.workId,
    workId: draft.item.workId,
    linkedItemIds: draft.memberItemIds,
    footprint: draft.footprint,
    quiet: false,
  };
}

/** Block a draft held behind an offer already admitted in this evaluation. */
function blockSerialHold(
  draft: CandidateDraft,
  admitted: readonly InFlightWork[],
  waiting: WaitingItem[],
): boolean {
  if (!hasSerialAreas(draft)) return false;
  const hold = serialPickupHold({
    areas: draft.repo.serializedAreas ?? [],
    areaGlobs: (area) => draft.repo.areaGlobs?.[area] ?? [],
    candidate: {
      workId: draft.item.workId,
      itemIds: draft.memberItemIds,
      footprint: draft.footprint,
      expedited: draft.expedited,
    },
    inFlight: [...(draft.repo.inFlight ?? []), ...admitted],
  });
  if (hold === undefined) return false;
  for (const workId of draft.memberWorkIds) {
    waiting.push({
      workId,
      repo: draft.repo.repo,
      status: "blocked",
      reasons: [
        {
          code: "serialized-hold",
          area: hold.area,
          behind: hold.behind,
          unknown: hold.unknown,
        },
      ],
      nextDeadlineMs: null,
    });
  }
  return true;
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
  // Serialized areas are occupied only by offers actually admitted in this order.
  const serialWork = new Map<string, InFlightWork[]>();

  for (const draft of orderedDrafts) {
    const repoName = draft.repo.repo;
    const repoUsed = perRepoCount.get(repoName) ?? 0;
    if (
      tryBlockDraftAdmission(
        draft,
        repoUsed,
        offers.length,
        globalLimit,
        claimedKeys,
        nowMs,
        waiting,
      )
    ) {
      continue;
    }
    const admittedSerial = serialWork.get(repoName) ?? [];
    if (blockSerialHold(draft, admittedSerial, waiting)) continue;
    for (const target of draft.exclusiveTargets) {
      claimedKeys.set(exclusiveTargetKey(target), draft.item.workId);
    }
    perRepoCount.set(repoName, repoUsed + 1);
    if (hasSerialAreas(draft)) {
      serialWork.set(repoName, [...admittedSerial, serialOccupant(draft)]);
    }
    offers.push(buildOfferFromDraft(draft, nowMs, offerTtlMs));
    // Record non-lead batch members only once the lead offer is actually admitted.
    for (const memberId of draft.memberWorkIds.slice(1)) {
      waiting.push({
        workId: memberId,
        repo: repoName,
        status: "batched",
        reasons: [{ code: "batched-with", leadWorkId: draft.item.workId }],
        nextDeadlineMs: null,
      });
    }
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
    if (
      repo.enrolled &&
      repo.coordinatorGranted &&
      isRepoHoldActive(repo, input.nowMs)
    ) {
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

/** Preserve existing overlap waits for open items not yet done (so brief pauses do not wipe history). */
function seedNextWaits(
  items: readonly WorkItemState[],
  existingWaits: Readonly<Record<string, OverlapWait>>,
): Record<string, OverlapWait> {
  const openIds = new Set(
    items.filter((i) => i.state !== "done").map((i) => i.workId),
  );
  const nextWaits: Record<string, OverlapWait> = {};
  for (const [workId, wait] of Object.entries(existingWaits)) {
    if (openIds.has(workId)) nextWaits[workId] = wait;
  }
  return nextWaits;
}

function collectRepoPickupDrafts(
  pickupsByRepo: ReadonlyMap<string, EligiblePickupEntry[]>,
  repoByName: ReadonlyMap<string, RepoState>,
  existingWaits: Readonly<Record<string, OverlapWait>>,
  nowMs: number,
  nextWaits: Record<string, OverlapWait>,
  waiting: WaitingItem[],
  hostRanking: RankingPolicy | undefined,
): CandidateDraft[] {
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
        nowMs,
        nextWaits,
        waiting,
        hostRanking,
      ),
    );
  }
  return pickupDrafts;
}

function collectEligibleDrafts(
  sortedItems: readonly WorkItemState[],
  repoByName: ReadonlyMap<string, RepoState>,
  repoItemsMap: ReadonlyMap<string, Map<string, WorkItemState[]>>,
  heldMap: ReadonlyMap<string, string>,
  existingWaits: Readonly<Record<string, OverlapWait>>,
  gateCtx: GateContext,
  duties: EligibleDutyOffer[],
  waiting: WaitingItem[],
  nextWaits: Record<string, OverlapWait>,
  hostRanking: RankingPolicy | undefined,
): CandidateDraft[] {
  const pickupsByRepo = new Map<string, EligiblePickupEntry[]>();
  const nonPickups: CandidateDraft[] = [];

  for (const item of sortedItems) {
    const repo = repoByName.get(item.repo);
    const repoMap =
      repoItemsMap.get(item.repo) ?? new Map<string, WorkItemState[]>();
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

  return [
    ...nonPickups,
    ...collectRepoPickupDrafts(
      pickupsByRepo,
      repoByName,
      existingWaits,
      gateCtx.nowMs,
      nextWaits,
      waiting,
      hostRanking,
    ),
  ];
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

  const existingWaits = input.overlapWaits ?? {};
  const duties = collectRedBaseDuties(input.repos, gateCtx);
  const waiting: WaitingItem[] = [];
  const nextWaits = seedNextWaits(sortedItems, existingWaits);

  const allDrafts = collectEligibleDrafts(
    sortedItems,
    repoByName,
    indexItemsByRepo(sortedItems),
    heldMap,
    existingWaits,
    gateCtx,
    duties,
    waiting,
    nextWaits,
    input.hostRanking,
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
      objectiveId: draft.item.objectiveId,
      memberCount: draft.memberWorkIds.length,
      expedited: draft.expedited,
      dispatched: draft.item.dispatched === true,
      draft,
    })),
    repoOrder: input.repos.map((r) => r.repo),
    repoWeights,
    turnState: input.turnState,
    hostRanking: input.hostRanking,
  });
  recordHostWithheld(turned.withheld, waiting);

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
    pickupOrder: turned.ordered
      .filter(({ actionKind }) => actionKind === "pickup")
      .map(({ workId }) => workId),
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
