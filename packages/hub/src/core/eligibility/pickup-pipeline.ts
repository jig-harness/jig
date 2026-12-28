// Scope: per-repository pickup pipeline (priority ranking -> work-batch grouping
// -> serialized area holds -> overlap walk) producing candidate drafts and waits.
import type { WorkOfferTarget } from "@jig/protocol/contract";
import {
  type BatchCandidate,
  type BatchGroup,
  batchPickups,
} from "./batching.ts";
import {
  dedupeExclusiveTargets,
  defaultExclusiveTargets,
  isExpeditedPickup,
  minDeadline,
  resolvedPickupBaseSha,
} from "./gates.ts";
import { globProblem } from "./glob.ts";
import {
  advanceMemberWait,
  combinedWait,
  createOverlapModel,
  type OverlapCandidate,
  type OverlapModel,
  overlapTurns,
  patienceKeyOf,
  placeMemberOverlap,
  type PlacedOverlap,
} from "./overlap.ts";
import {
  isWeightedLane,
  laneShares,
  type RankedItem,
  rankItems,
} from "./ranking.ts";
import {
  type ExclusiveTargetSpec,
  type Footprint,
  type InFlightWork,
  type OverlapTier,
  type OverlapWait,
  type PriorityLane,
  type RankingPolicy,
  type RepoState,
  UNKNOWN_FOOTPRINT,
  type WaitingItem,
  type WaitReason,
  WEIGHTED_LANES,
  type WeightedLane,
  type WorkItemState,
} from "./types.ts";

export interface CandidateDraft {
  readonly item: WorkItemState;
  readonly repo: RepoState;
  readonly attempt: number;
  readonly lane: PriorityLane | "unallocated";
  readonly objective: string | null;
  readonly overlapTier: OverlapTier;
  readonly overlapCost: number;
  readonly patienceEndsMs: number | null;
  readonly promotesAtMs: number | null;
  readonly boundPath: string | null;
  readonly boundPaths: readonly string[];
  readonly expedited: boolean;
  readonly target: WorkOfferTarget;
  readonly memberWorkIds: readonly string[];
  readonly memberItemIds: readonly string[];
  readonly footprint: Footprint;
  readonly exclusiveTargets: readonly ExclusiveTargetSpec[];
  readonly reason: string;
}

export interface EligiblePickupEntry {
  readonly item: WorkItemState;
  readonly attempt: number;
}

/** Validate configured repo globs (`areaGlobs`, `overlap.ignore`) so malformed patterns fail closed. */
function invalidRepoGlobReason(repo: RepoState): string | null {
  for (const pattern of repo.overlap?.ignore ?? []) {
    const problem = globProblem(pattern);
    if (problem !== null) {
      return `invalid overlap.ignore glob "${pattern}": ${problem}`;
    }
  }
  for (const [area, patterns] of Object.entries(repo.areaGlobs ?? {})) {
    for (const pattern of patterns) {
      const problem = globProblem(pattern);
      if (problem !== null) {
        return `invalid areaGlobs[${area}] glob "${pattern}": ${problem}`;
      }
    }
  }
  return null;
}

function buildPickupTarget(
  lead: WorkItemState,
  memberItemIds: readonly string[],
  repo: RepoState,
): WorkOfferTarget {
  if (lead.target.targetKind !== "pickup") return lead.target;
  const baseSha = resolvedPickupBaseSha(lead, repo) ?? lead.target.baseSha;
  if (memberItemIds.length > 1) {
    return {
      targetKind: "pickup",
      itemId: lead.target.itemId,
      subjects: [...memberItemIds],
      baseSha,
    };
  }
  return {
    targetKind: "pickup",
    itemId: lead.target.itemId,
    ...(lead.target.subjects !== undefined
      ? { subjects: [...lead.target.subjects] }
      : {}),
    baseSha,
  };
}

function pushGroupWait(
  waiting: WaitingItem[],
  repoName: string,
  memberWorkIds: readonly string[],
  status: WaitingItem["status"],
  reasons: readonly WaitReason[],
  nextDeadlineMs: number | null,
): void {
  for (const workId of memberWorkIds) {
    waiting.push({
      workId,
      repo: repoName,
      status,
      reasons,
      nextDeadlineMs,
    });
  }
}

function serialConfigGate(
  repo: RepoState,
  groups: readonly BatchGroup[],
  waiting: WaitingItem[],
): BatchGroup[] {
  const undecidedReason =
    repo.serializedUndecidedReason ?? invalidRepoGlobReason(repo);
  if (undecidedReason === null) return [...groups];
  for (const group of groups) {
    pushGroupWait(
      waiting,
      repo.repo,
      group.memberWorkIds,
      "blocked",
      [{ code: "serialized-undecided", detail: undecidedReason }],
      null,
    );
  }
  return [];
}

function draftFromPlaced(
  placed: PlacedOverlap,
  group: BatchGroup,
  entry: EligiblePickupEntry,
  rankInfo: RankedItem,
  repo: RepoState,
  byWorkId: ReadonlyMap<string, EligiblePickupEntry>,
): CandidateDraft {
  const members = group.memberWorkIds
    .map((id) => byWorkId.get(id)?.item)
    .filter((i): i is WorkItemState => i !== undefined);
  const exclusiveTargets = dedupeExclusiveTargets(
    members.flatMap((m) => defaultExclusiveTargets(m)),
  );
  const batchSuffix =
    group.memberWorkIds.length > 1
      ? `; batch of ${group.memberItemIds.join(", ")}`
      : "";
  return {
    item: entry.item,
    repo,
    attempt: entry.attempt,
    lane: rankInfo.lane,
    objective: rankInfo.objective,
    overlapTier: placed.tier,
    overlapCost: placed.evaluation.cost,
    patienceEndsMs: placed.patienceEndsMs,
    promotesAtMs: placed.promotesAtMs,
    boundPath: placed.evaluation.bound?.path ?? null,
    boundPaths: placed.evaluation.boundPaths,
    expedited: placed.expedited,
    target: buildPickupTarget(entry.item, group.memberItemIds, repo),
    memberWorkIds: group.memberWorkIds,
    memberItemIds: group.memberItemIds,
    footprint: group.footprint,
    exclusiveTargets,
    reason: `${rankInfo.reason} (tier ${placed.tier})${batchSuffix}`,
  };
}

function recordMemberWaits(
  group: BatchGroup,
  placed: PlacedOverlap,
  existingWaits: Readonly<Record<string, OverlapWait>>,
  overlapModel: OverlapModel,
  nowMs: number,
  nextWaits: Record<string, OverlapWait>,
): void {
  // Update each member from its own prior wait so a new batch member never inherits another's promotion.
  for (const memberId of group.memberWorkIds) {
    const updated = advanceMemberWait(
      existingWaits[memberId],
      placed.raw,
      placed.expedited,
      nowMs,
      overlapModel.settings,
    );
    if (updated !== null) nextWaits[memberId] = updated;
    else delete nextWaits[memberId];
  }
}

function latestDeadline(values: readonly (number | null)[]): number | null {
  const present = values.filter((v): v is number => v !== null);
  return present.length === 0 ? null : Math.max(...present);
}

/**
 * Gate a batch group's placement on every member's own wait so one member's
 * promotion or patience never grants early admission to a newly added sibling.
 */
function gatePlacedByMembers(
  placed: PlacedOverlap,
  group: BatchGroup,
  byWorkId: ReadonlyMap<string, EligiblePickupEntry>,
  existingWaits: Readonly<Record<string, OverlapWait>>,
  overlapModel: OverlapModel,
  nowMs: number,
): PlacedOverlap {
  if (group.memberWorkIds.length <= 1) return placed;
  const members = group.memberWorkIds.map((id) => {
    const entry = byWorkId.get(id) as EligiblePickupEntry;
    return placeMemberOverlap(
      {
        workId: id,
        priority: patienceKeyOf(entry.item.priority),
        footprint: group.footprint,
      },
      placed.evaluation,
      existingWaits[id],
      nowMs,
      overlapModel.settings,
    );
  });
  const tier = Math.max(...members.map((m) => m.tier)) as OverlapTier;
  return {
    ...placed,
    tier,
    patienceEndsMs:
      tier === 2 ? latestDeadline(members.map((m) => m.patienceEndsMs)) : null,
    promotesAtMs:
      tier === 3 ? latestDeadline(members.map((m) => m.promotesAtMs)) : null,
  };
}

function recordPlacedOverlap(
  placed: PlacedOverlap,
  group: BatchGroup,
  entry: EligiblePickupEntry,
  rankInfo: RankedItem,
  repo: RepoState,
  byWorkId: ReadonlyMap<string, EligiblePickupEntry>,
  overlapModel: OverlapModel,
  existingWaits: Readonly<Record<string, OverlapWait>>,
  nowMs: number,
  nextWaits: Record<string, OverlapWait>,
  waiting: WaitingItem[],
): CandidateDraft | null {
  const gated = gatePlacedByMembers(
    placed,
    group,
    byWorkId,
    existingWaits,
    overlapModel,
    nowMs,
  );
  recordMemberWaits(
    group,
    gated,
    existingWaits,
    overlapModel,
    nowMs,
    nextWaits,
  );
  if (overlapModel.settings.holdTier3 === true && gated.tier === 3) {
    const promotesAtMs =
      gated.promotesAtMs ?? nowMs + overlapModel.settings.boundPatienceMs + 1;
    pushGroupWait(
      waiting,
      repo.repo,
      group.memberWorkIds,
      "blocked",
      [
        {
          code: "overlap-bound",
          boundPath: gated.evaluation.bound?.path ?? "",
          boundPaths: gated.evaluation.boundPaths,
          cost: gated.evaluation.cost,
          promotesAtMs,
        },
      ],
      minDeadline(null, promotesAtMs, nowMs),
    );
    return null;
  }
  return draftFromPlaced(gated, group, entry, rankInfo, repo, byWorkId);
}

function buildGroupWaitMap(
  groups: readonly BatchGroup[],
  existingWaits: Readonly<Record<string, OverlapWait>>,
  nowMs: number,
): Map<string, OverlapWait> {
  const waitMap = new Map<string, OverlapWait>();
  for (const group of groups) {
    const joined = combinedWait(
      group.memberWorkIds.map((id) => existingWaits[id]),
      nowMs,
    );
    if (joined !== undefined) waitMap.set(group.leadWorkId, joined);
  }
  return waitMap;
}

function buildOverlapCandidates(
  groups: readonly BatchGroup[],
  byWorkId: ReadonlyMap<string, EligiblePickupEntry>,
): OverlapCandidate[] {
  return groups.map((group) => {
    const lead = (byWorkId.get(group.leadWorkId) as EligiblePickupEntry).item;
    return {
      workId: group.leadWorkId,
      priority: patienceKeyOf(lead.priority),
      footprint: group.footprint,
    };
  });
}

function collectOverlapDrafts(input: {
  readonly repo: RepoState;
  readonly groups: readonly BatchGroup[];
  readonly byWorkId: ReadonlyMap<string, EligiblePickupEntry>;
  readonly rankedById: ReadonlyMap<string, RankedItem>;
  readonly inFlight: readonly InFlightWork[];
  readonly overlapModel: OverlapModel;
  readonly existingWaits: Readonly<Record<string, OverlapWait>>;
  readonly nowMs: number;
  readonly nextWaits: Record<string, OverlapWait>;
  readonly waiting: WaitingItem[];
}): CandidateDraft[] {
  const { repo, groups, byWorkId, rankedById, overlapModel, nowMs } = input;
  const waitMap = buildGroupWaitMap(groups, input.existingWaits, nowMs);
  const groupByLead = new Map(groups.map((g) => [g.leadWorkId, g]));
  const candidates = buildOverlapCandidates(groups, byWorkId);

  // Step overlapTurns manually so items beyond repo.maxOffers do not inflate in-flight overlap.
  const turns = overlapTurns(
    candidates,
    input.inFlight,
    waitMap,
    overlapModel,
    nowMs,
  );
  const maxAdmit = repo.maxOffers ?? Number.POSITIVE_INFINITY;
  let admittedCount = 0;
  const drafts: CandidateDraft[] = [];
  let turn = turns.next();
  while (!turn.done) {
    const placed = turn.value;
    const group = groupByLead.get(placed.candidate.workId);
    const entry = byWorkId.get(placed.candidate.workId);
    const rankInfo = rankedById.get(placed.candidate.workId);
    const draft =
      group !== undefined && entry !== undefined && rankInfo !== undefined
        ? recordPlacedOverlap(
            placed,
            group,
            entry,
            rankInfo,
            repo,
            byWorkId,
            overlapModel,
            input.existingWaits,
            nowMs,
            input.nextWaits,
            input.waiting,
          )
        : null;
    const startedInFlight = draft !== null && admittedCount < maxAdmit;
    if (draft !== null) drafts.push(draft);
    if (startedInFlight) admittedCount += 1;
    turn = turns.next(startedInFlight);
  }
  return drafts;
}

function hostRankingWithholdReason(
  lane: RankedItem["lane"],
  expedited: boolean,
  dispatched: boolean,
  pausedLanes: ReadonlySet<WeightedLane>,
  unallocatedPolicy: NonNullable<RankingPolicy["unallocatedPolicy"]>,
): WaitReason | null {
  if (!expedited && isWeightedLane(lane) && pausedLanes.has(lane)) {
    return { code: "lane-paused", lane };
  }
  if (
    lane === "unallocated" &&
    !dispatched &&
    (unallocatedPolicy === "hold" ||
      (unallocatedPolicy === "hold-unless-urgent" && !expedited))
  ) {
    return {
      code: "unallocated-held",
      detail: `unallocated work is held by policy (${unallocatedPolicy})`,
    };
  }
  return null;
}

function filterHostWithheldRanked(
  ordered: readonly RankedItem[],
  byWorkId: ReadonlyMap<string, EligiblePickupEntry>,
  repo: RepoState,
  hostRanking: RankingPolicy | undefined,
  waiting: WaitingItem[],
): RankedItem[] {
  if (hostRanking?.enforce !== true) return [...ordered];
  const shares = laneShares(hostRanking.weights);
  const pausedLanes = new Set<WeightedLane>(
    WEIGHTED_LANES.filter((lane) => shares[lane] === 0),
  );
  const unallocatedPolicy = hostRanking.unallocatedPolicy ?? "start";
  const kept: RankedItem[] = [];
  for (const r of ordered) {
    const entry = byWorkId.get(r.workId);
    const expedited =
      entry !== undefined && isExpeditedPickup(entry.item, repo);
    const reason = hostRankingWithholdReason(
      r.lane,
      expedited,
      entry?.item.dispatched === true,
      pausedLanes,
      unallocatedPolicy,
    );
    if (reason !== null) {
      waiting.push({
        workId: r.workId,
        repo: repo.repo,
        status: "blocked",
        reasons: [reason],
        nextDeadlineMs: null,
      });
    } else {
      kept.push(r);
    }
  }
  return kept;
}

/** Run ranking, batching, serialized holds and overlap ordering for one repository's pickups. */
export function evaluateRepoPickups(
  repo: RepoState,
  eligiblePickups: readonly EligiblePickupEntry[],
  existingWaits: Readonly<Record<string, OverlapWait>>,
  nowMs: number,
  nextWaits: Record<string, OverlapWait>,
  waiting: WaitingItem[],
  hostRanking?: RankingPolicy,
): CandidateDraft[] {
  if (eligiblePickups.length === 0) return [];
  const byWorkId = new Map(eligiblePickups.map((e) => [e.item.workId, e]));
  const ranked = rankItems(
    eligiblePickups.map(({ item }) => ({
      workId: item.workId,
      repo: item.repo,
      itemId: item.issueKey ?? item.itemId,
      priority: item.priority,
      labels: item.labels,
      lane: item.lane,
      objectiveId: item.objectiveId,
      objectiveIndex: item.objectiveIndex,
      epicPosition: item.epicPosition,
      dispatched: item.dispatched,
    })),
    repo.ranking,
  );
  for (const held of ranked.withheld) {
    waiting.push({
      workId: held.workId,
      repo: repo.repo,
      status: "blocked",
      reasons: [
        held.code === "lane-paused"
          ? {
              code: "lane-paused",
              lane: held.lane as Exclude<typeof held.lane, "unallocated">,
            }
          : { code: "unallocated-held", detail: held.detail },
      ],
      nextDeadlineMs: null,
    });
  }
  // Filter hostRanking-withheld pickups before batching, serialization and overlap so
  // paused-lane items never occupy serialized areas or overlap slots and starve active lanes.
  const activeRanked = filterHostWithheldRanked(
    ranked.ordered,
    byWorkId,
    repo,
    hostRanking,
    waiting,
  );
  if (activeRanked.length === 0) return [];

  const overlapModel = createOverlapModel({
    settings: repo.overlap,
    fileRates: repo.fileRates,
    areaGlobs: repo.areaGlobs,
  });
  const inFlight: readonly InFlightWork[] = repo.inFlight ?? [];
  const batchCandidates: BatchCandidate[] = activeRanked.map((r) => {
    const entry = byWorkId.get(r.workId) as EligiblePickupEntry;
    return {
      workId: entry.item.workId,
      itemId: entry.item.itemId,
      lane: r.lane,
      priority: entry.item.priority,
      size: entry.item.size,
      labels: entry.item.labels,
      areas: entry.item.areas,
      epicId: entry.item.epicId,
      batchAllowed: entry.item.batchAllowed,
      relaunch: entry.item.relaunch,
      footprint: entry.item.footprint ?? UNKNOWN_FOOTPRINT,
    };
  });
  const groups = batchPickups(
    batchCandidates,
    repo.batch === undefined
      ? undefined
      : {
          policy: repo.batch,
          inFlight,
          overlapModel,
          enforceOrderContiguity:
            repo.ranking?.enforce === true || hostRanking?.enforce === true,
        },
  );

  const unheldGroups = serialConfigGate(repo, groups, waiting);
  return collectOverlapDrafts({
    repo,
    groups: unheldGroups,
    byWorkId,
    rankedById: new Map(activeRanked.map((r) => [r.workId, r])),
    inFlight,
    overlapModel,
    existingWaits,
    nowMs,
    nextWaits,
    waiting,
  });
}
