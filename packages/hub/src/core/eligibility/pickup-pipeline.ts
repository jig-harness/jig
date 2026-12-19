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
} from "./gates.ts";
import {
  combinedWait,
  createOverlapModel,
  type OverlapCandidate,
  type OverlapModel,
  patienceKeyOf,
  type PlacedOverlap,
  serialPickupHolds,
  walkOverlap,
} from "./overlap.ts";
import { type RankedItem, rankItems } from "./ranking.ts";
import {
  type ExclusiveTargetSpec,
  type InFlightWork,
  type OverlapTier,
  type OverlapWait,
  type PriorityLane,
  type RepoState,
  UNKNOWN_FOOTPRINT,
  type WaitingItem,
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
  readonly expedited: boolean;
  readonly target: WorkOfferTarget;
  readonly memberWorkIds: readonly string[];
  readonly exclusiveTargets: readonly ExclusiveTargetSpec[];
  readonly reason: string;
}

export interface EligiblePickupEntry {
  readonly item: WorkItemState;
  readonly attempt: number;
}

function buildPickupTarget(
  lead: WorkItemState,
  memberItemIds: readonly string[],
  repo: RepoState,
): WorkOfferTarget {
  if (lead.target.targetKind !== "pickup") return lead.target;
  const baseSha =
    lead.target.baseSha || repo.defaultBranchSha || "0".repeat(40);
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

function applySerialHolds(
  repo: RepoState,
  groups: readonly BatchGroup[],
  byWorkId: ReadonlyMap<string, EligiblePickupEntry>,
  inFlight: readonly InFlightWork[],
  overlapModel: OverlapModel,
  waiting: WaitingItem[],
): BatchGroup[] {
  if (repo.serializedUndecidedReason != null) {
    for (const group of groups) {
      waiting.push({
        workId: group.leadWorkId,
        repo: repo.repo,
        status: "blocked",
        reasons: [
          {
            code: "serialized-undecided",
            detail: repo.serializedUndecidedReason,
          },
        ],
        nextDeadlineMs: null,
      });
    }
    return [];
  }
  const serialHeld = serialPickupHolds({
    areas: repo.serializedAreas ?? [],
    areaGlobs: (area) => overlapModel.areaGlobs(area),
    candidates: groups.map((group) => {
      const lead = (byWorkId.get(group.leadWorkId) as EligiblePickupEntry).item;
      return {
        workId: group.leadWorkId,
        itemIds: group.memberItemIds,
        footprint: group.footprint,
        expedited: isExpeditedPickup(lead, repo),
      };
    }),
    inFlight,
  });
  return groups.filter((group) => {
    const hold = serialHeld.get(group.leadWorkId);
    if (hold === undefined) return true;
    waiting.push({
      workId: group.leadWorkId,
      repo: repo.repo,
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
    return false;
  });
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
    expedited: placed.expedited,
    target: buildPickupTarget(entry.item, group.memberItemIds, repo),
    memberWorkIds: group.memberWorkIds,
    exclusiveTargets,
    reason: `${rankInfo.reason} (tier ${placed.tier})${batchSuffix}`,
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
  nowMs: number,
  nextWaits: Record<string, OverlapWait>,
  waiting: WaitingItem[],
): CandidateDraft | null {
  if (placed.wait !== null) {
    for (const memberId of group.memberWorkIds) {
      nextWaits[memberId] = placed.wait;
    }
  }
  if (overlapModel.settings.holdTier3 === true && placed.tier === 3) {
    const promotesAtMs =
      placed.promotesAtMs ?? nowMs + overlapModel.settings.boundPatienceMs + 1;
    waiting.push({
      workId: group.leadWorkId,
      repo: repo.repo,
      status: "blocked",
      reasons: [
        {
          code: "overlap-bound",
          boundPath: placed.evaluation.bound?.path ?? "",
          boundPaths: placed.evaluation.boundPaths,
          cost: placed.evaluation.cost,
          promotesAtMs,
        },
      ],
      nextDeadlineMs: minDeadline(null, promotesAtMs, nowMs),
    });
    return null;
  }
  return draftFromPlaced(placed, group, entry, rankInfo, repo, byWorkId);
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
  const waitMap = new Map<string, OverlapWait>();
  for (const group of groups) {
    const joined = combinedWait(
      group.memberWorkIds.map((id) => input.existingWaits[id]),
    );
    if (joined !== undefined) waitMap.set(group.leadWorkId, joined);
  }
  const groupByLead = new Map(groups.map((g) => [g.leadWorkId, g]));
  const candidates: OverlapCandidate[] = groups.map((group) => {
    const lead = (byWorkId.get(group.leadWorkId) as EligiblePickupEntry).item;
    return {
      workId: group.leadWorkId,
      priority: patienceKeyOf(lead.priority),
      footprint: group.footprint,
    };
  });
  const placedList = walkOverlap(
    candidates,
    input.inFlight,
    waitMap,
    overlapModel,
    nowMs,
  );

  const drafts: CandidateDraft[] = [];
  for (const placed of placedList) {
    const group = groupByLead.get(placed.candidate.workId);
    const entry = byWorkId.get(placed.candidate.workId);
    const rankInfo = rankedById.get(placed.candidate.workId);
    if (group === undefined || entry === undefined || rankInfo === undefined) {
      continue;
    }
    const draft = recordPlacedOverlap(
      placed,
      group,
      entry,
      rankInfo,
      repo,
      byWorkId,
      overlapModel,
      nowMs,
      input.nextWaits,
      input.waiting,
    );
    if (draft !== null) drafts.push(draft);
  }
  return drafts;
}

/** Run ranking, batching, serialized holds and overlap ordering for one repository's pickups. */
export function evaluateRepoPickups(
  repo: RepoState,
  eligiblePickups: readonly EligiblePickupEntry[],
  existingWaits: Readonly<Record<string, OverlapWait>>,
  nowMs: number,
  nextWaits: Record<string, OverlapWait>,
  waiting: WaitingItem[],
): CandidateDraft[] {
  if (eligiblePickups.length === 0) return [];
  const byWorkId = new Map(eligiblePickups.map((e) => [e.item.workId, e]));
  const ranked = rankItems(
    eligiblePickups.map(({ item }) => ({
      workId: item.workId,
      repo: item.repo,
      itemId: item.itemId,
      priority: item.priority,
      labels: item.labels,
      lane: item.lane,
      objectiveId: item.objectiveId,
      objectiveIndex: item.objectiveIndex,
      epicPosition: item.epicPosition,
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

  const overlapModel = createOverlapModel({
    settings: repo.overlap,
    fileRates: repo.fileRates,
    areaGlobs: repo.areaGlobs,
  });
  const inFlight: readonly InFlightWork[] = repo.inFlight ?? [];
  const batchCandidates: BatchCandidate[] = ranked.ordered.map((r) => {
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
      : { policy: repo.batch, inFlight, overlapModel },
  );
  for (const group of groups) {
    for (const memberId of group.memberWorkIds.slice(1)) {
      waiting.push({
        workId: memberId,
        repo: repo.repo,
        status: "batched",
        reasons: [{ code: "batched-with", leadWorkId: group.leadWorkId }],
        nextDeadlineMs: null,
      });
    }
  }

  const unheldGroups = applySerialHolds(
    repo,
    groups,
    byWorkId,
    inFlight,
    overlapModel,
    waiting,
  );
  return collectOverlapDrafts({
    repo,
    groups: unheldGroups,
    byWorkId,
    rankedById: new Map(ranked.ordered.map((r) => [r.workId, r])),
    inFlight,
    overlapModel,
    existingWaits,
    nowMs,
    nextWaits,
    waiting,
  });
}
