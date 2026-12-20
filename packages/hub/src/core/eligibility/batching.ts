// Scope: work-batch grouping ported from v0.442.5
// (`plugin/dispatch/lib/queue-batch.ts`, `queue-batch-footprints.ts`).
// Groups small independent same-area pickups within the same priority lane and
// in-flight overlap bucket, preferring siblings by shared file/directory/epic affinity.
import {
  canonicalFootprint,
  combinedFootprint,
  evaluateFootprint,
  type OverlapModel,
  patienceKeyOf,
} from "./overlap.ts";
import {
  type BatchPolicy,
  type Footprint,
  type InFlightWork,
  type PriorityLane,
  UNKNOWN_FOOTPRINT,
} from "./types.ts";

const BUILTIN_SOLO_FLAGS = [
  "security",
  "has-migration",
  "breaking",
  "sensitive",
] as const;

export type InFlightBucket = "clean" | "overlap" | "bound" | "unknown";

export interface BatchCandidate {
  readonly workId: string;
  readonly itemId: string;
  readonly lane: PriorityLane | "unallocated";
  readonly priority?: number | undefined;
  readonly size?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly areas?: readonly string[] | undefined;
  readonly epicId?: string | undefined;
  readonly batchAllowed?: boolean | undefined;
  readonly relaunch?: boolean | undefined;
  readonly footprint: Footprint;
}

export interface BatchGroup {
  readonly leadWorkId: string;
  readonly memberWorkIds: readonly string[];
  readonly memberItemIds: readonly string[];
  readonly footprint: Footprint;
  readonly area: string | null;
}

export interface BatchingContext {
  readonly policy: BatchPolicy;
  readonly inFlight?: readonly InFlightWork[];
  readonly overlapModel?: OverlapModel;
  /** When true (enforced priority ranking), only contiguous members in ranked order may share a batch. */
  readonly enforceOrderContiguity?: boolean;
}

/** Classify a candidate against in-flight work so overlapping/unknown items never drag clean siblings down. */
export function inFlightBucketOf(
  footprint: Footprint,
  inFlight: readonly InFlightWork[],
  model: OverlapModel,
): InFlightBucket {
  if (!footprint.known) return "unknown";
  const evaluation = evaluateFootprint(footprint, inFlight, model);
  if (evaluation.bound !== null) return "bound";
  return evaluation.cost > 0 ? "overlap" : "clean";
}

function parentDir(path: string): string | null {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash + 1) : null;
}

function dirsHoldAny(
  dirs: readonly string[],
  files: readonly string[],
  otherDirs: readonly string[],
): boolean {
  return dirs.some(
    (d) =>
      files.some((f) => f.startsWith(d)) ||
      otherDirs.some((o) => o.startsWith(d)),
  );
}

function sharesDirectory(a: Footprint, b: Footprint): boolean {
  if (
    dirsHoldAny(a.dirs, b.files, b.dirs) ||
    dirsHoldAny(b.dirs, a.files, a.dirs)
  ) {
    return true;
  }
  const dirsA = new Set(
    a.files.map(parentDir).filter((d): d is string => d !== null),
  );
  if (dirsA.size === 0) return false;
  return b.files.some((f) => {
    const dir = parentDir(f);
    return dir !== null && dirsA.has(dir);
  });
}

/**
 * Affinity between an accumulated batch footprint + lead epic and a sibling candidate:
 * shared file (6), shared directory (4), same epic (+1 on file/dir or 2 alone), else 0.
 */
export function siblingAffinity(
  batchFp: Footprint,
  leadEpic: string | undefined,
  candidateFp: Footprint,
  candidateEpic: string | undefined,
  model?: OverlapModel,
): number {
  const sameEpic =
    leadEpic !== undefined &&
    candidateEpic !== undefined &&
    leadEpic === candidateEpic;
  if (model !== undefined && batchFp.known && candidateFp.known) {
    const a = canonicalFootprint(batchFp, model);
    const b = canonicalFootprint(candidateFp, model);
    const filesB = new Set(b.files);
    if (a.files.some((f) => filesB.has(f))) return sameEpic ? 7 : 6;
    if (sharesDirectory(a, b)) return sameEpic ? 5 : 4;
  }
  return sameEpic ? 2 : 0;
}

function hasSoloFlag(
  labels: readonly string[] | undefined,
  policy: BatchPolicy,
): boolean {
  if (labels === undefined || labels.length === 0) return false;
  const soloSet = new Set(
    [...BUILTIN_SOLO_FLAGS, ...(policy.soloFlags ?? [])].map((s) =>
      s.toLowerCase(),
    ),
  );
  return labels.some((label) => soloSet.has(label.toLowerCase()));
}

function singleAreaOf(areas: readonly string[] | undefined): string | null {
  if (areas === undefined) return null;
  const uniqueAreas = [...new Set(areas)];
  return uniqueAreas.length === 1 ? (uniqueAreas[0] ?? null) : null;
}

function isBatchableSize(
  size: string | undefined,
  policy: BatchPolicy,
): boolean {
  const normalized = size?.toLowerCase() ?? "";
  if (!Object.hasOwn(policy.sizePoints, normalized)) return false;
  const ownSizes = (policy.ownPickupSizes ?? []).map((s) => s.toLowerCase());
  return !ownSizes.includes(normalized);
}

function isUnbatchablePriority(
  priority: number | undefined,
  model?: OverlapModel,
): boolean {
  if (
    priority === undefined ||
    !Number.isFinite(priority) ||
    priority <= 1 ||
    priority > 4
  ) {
    return true;
  }
  const expedite = model?.settings.expedite ?? ["urgent"];
  return expedite.includes(patienceKeyOf(priority));
}

function isBatchable(
  candidate: BatchCandidate,
  policy: BatchPolicy,
  model?: OverlapModel,
): boolean {
  if (!policy.enabled || policy.maxItems < 2 || policy.pointBudget <= 0) {
    return false;
  }
  if (
    candidate.batchAllowed === false ||
    candidate.relaunch === true ||
    isUnbatchablePriority(candidate.priority, model)
  ) {
    return false;
  }
  return (
    isBatchableSize(candidate.size, policy) &&
    !hasSoloFlag(candidate.labels, policy)
  );
}

function bestFittingIndex(
  pool: readonly BatchCandidate[],
  remainingBudget: number,
  costOf: (candidate: BatchCandidate) => number | undefined,
  scoreOf: (candidate: BatchCandidate) => number,
): number {
  let bestAt = -1;
  let bestScore = -1;
  for (let i = 0; i < pool.length; i++) {
    const candidate = pool[i];
    if (candidate === undefined) continue;
    const cost = costOf(candidate);
    if (cost === undefined || cost > remainingBudget) continue;
    const score = scoreOf(candidate);
    if (score > bestScore) {
      bestScore = score;
      bestAt = i;
    }
  }
  return bestAt;
}

function selectBatchMembers(
  group: readonly BatchCandidate[],
  policy: BatchPolicy,
  model?: OverlapModel,
): BatchCandidate[] {
  const costOf = (c: BatchCandidate) =>
    policy.sizePoints[c.size?.toLowerCase() ?? ""];
  const leadIndex = group.findIndex((c) => {
    const cost = costOf(c);
    return cost !== undefined && cost <= policy.pointBudget;
  });
  if (leadIndex < 0) return [];
  const lead = group[leadIndex] as BatchCandidate;
  let points = costOf(lead) as number;
  const members: BatchCandidate[] = [lead];
  let batchFp = lead.footprint;
  const pool = group.slice(leadIndex + 1);
  while (members.length < policy.maxItems && pool.length > 0) {
    const bestAt = bestFittingIndex(
      pool,
      policy.pointBudget - points,
      costOf,
      (candidate) =>
        siblingAffinity(
          batchFp,
          lead.epicId,
          candidate.footprint,
          candidate.epicId,
          model,
        ),
    );
    if (bestAt < 0) break;
    const chosen = pool.splice(bestAt, 1)[0] as BatchCandidate;
    points += costOf(chosen) ?? 0;
    members.push(chosen);
    batchFp = combinedFootprint([batchFp, chosen.footprint]);
  }
  return members;
}

function soloGroup(candidate: BatchCandidate): BatchGroup {
  return {
    leadWorkId: candidate.workId,
    memberWorkIds: [candidate.workId],
    memberItemIds: [candidate.itemId],
    footprint: candidate.footprint,
    area: singleAreaOf(candidate.areas),
  };
}

function selectContiguousMembers(
  run: readonly BatchCandidate[],
  policy: BatchPolicy,
): BatchCandidate[] {
  const costOf = (c: BatchCandidate) =>
    policy.sizePoints[c.size?.toLowerCase() ?? ""];
  const leadIndex = run.findIndex((c) => {
    const cost = costOf(c);
    return cost !== undefined && cost <= policy.pointBudget;
  });
  if (leadIndex < 0) return [];
  const lead = run[leadIndex] as BatchCandidate;
  let points = costOf(lead) as number;
  const members: BatchCandidate[] = [lead];
  for (let i = leadIndex + 1; i < run.length; i++) {
    if (members.length >= policy.maxItems) break;
    const next = run[i] as BatchCandidate;
    const cost = costOf(next);
    if (cost === undefined || points + cost > policy.pointBudget) break;
    points += cost;
    members.push(next);
  }
  return members;
}

function bucketCandidates(
  candidates: readonly BatchCandidate[],
  context: BatchingContext,
): Map<string, BatchCandidate[]> {
  const { policy, inFlight, overlapModel } = context;
  const buckets = new Map<string, BatchCandidate[]>();
  for (const candidate of candidates) {
    if (!isBatchable(candidate, policy, overlapModel)) continue;
    const area = singleAreaOf(candidate.areas);
    if (area === null) continue;
    const bucket =
      inFlight !== undefined && overlapModel !== undefined
        ? inFlightBucketOf(candidate.footprint, inFlight, overlapModel)
        : "";
    const key = `${candidate.lane}\0${bucket}\0${area}`;
    const list = buckets.get(key) ?? [];
    list.push(candidate);
    buckets.set(key, list);
  }
  return buckets;
}

function splitNonContiguous(
  members: readonly BatchCandidate[],
  rankIndex: ReadonlyMap<string, number>,
): BatchCandidate[][] {
  if (members.length < 2) return [[...members]];
  const sorted = [...members].sort(
    (a, b) => (rankIndex.get(a.workId) ?? 0) - (rankIndex.get(b.workId) ?? 0),
  );
  const runs: BatchCandidate[][] = [];
  let current: BatchCandidate[] = [sorted[0] as BatchCandidate];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1] as BatchCandidate;
    const next = sorted[i] as BatchCandidate;
    if (
      (rankIndex.get(next.workId) ?? 0) ===
      (rankIndex.get(prev.workId) ?? 0) + 1
    ) {
      current.push(next);
    } else {
      runs.push(current);
      current = [next];
    }
  }
  runs.push(current);
  return runs;
}

/**
 * Group ranked pickup candidates into single or multi-item batch offers while
 * preserving the lead's ranked order. Under `enforceOrderContiguity`, members
 * separated by another ranked item split into contiguous runs so lower-ranked
 * items never jump ahead of intervening work.
 */
function collectBatchMembers(
  group: readonly BatchCandidate[],
  policy: BatchPolicy,
  model?: OverlapModel,
): BatchCandidate[][] {
  const remaining = [...group];
  const batches: BatchCandidate[][] = [];
  while (remaining.length >= 2) {
    const members = selectBatchMembers(remaining, policy, model);
    if (members.length === 0) break;
    const lead = members[0] as BatchCandidate;
    remaining.splice(remaining.indexOf(lead), 1);
    if (members.length < 2) continue;
    for (const member of members.slice(1)) {
      remaining.splice(remaining.indexOf(member), 1);
    }
    batches.push(members);
  }
  return batches;
}

function collectContiguousBatches(
  run: readonly BatchCandidate[],
  policy: BatchPolicy,
): BatchCandidate[][] {
  const remaining = [...run];
  const batches: BatchCandidate[][] = [];
  while (remaining.length >= 2) {
    const members = selectContiguousMembers(remaining, policy);
    if (members.length === 0) break;
    const leadIndex = remaining.indexOf(members[0] as BatchCandidate);
    remaining.splice(leadIndex, members.length);
    if (members.length >= 2) batches.push(members);
  }
  return batches;
}

/**
 * Group ranked pickup candidates into single or multi-item batch offers while
 * preserving the lead's ranked order. Under `enforceOrderContiguity`, members
 * separated by another ranked item split into contiguous runs so lower-ranked
 * items never jump ahead of intervening work.
 */
export function batchPickups(
  candidates: readonly BatchCandidate[],
  context: BatchingContext | undefined,
): BatchGroup[] {
  if (context === undefined || !context.policy.enabled) {
    return candidates.map(soloGroup);
  }
  const rankIndex = new Map(candidates.map((c, i) => [c.workId, i]));
  const buckets = bucketCandidates(candidates, context);
  const batchedByLead = new Map<string, BatchGroup>();
  const absorbed = new Set<string>();
  for (const group of buckets.values()) {
    const runs = context.enforceOrderContiguity
      ? splitNonContiguous(group, rankIndex).flatMap((run) =>
          collectContiguousBatches(run, context.policy),
        )
      : collectBatchMembers(group, context.policy, context.overlapModel);
    for (const run of runs) {
      const lead = run[0] as BatchCandidate;
      batchedByLead.set(lead.workId, {
        leadWorkId: lead.workId,
        memberWorkIds: run.map((m) => m.workId),
        memberItemIds: run.map((m) => m.itemId),
        footprint: combinedFootprint(
          run.map((m) => m.footprint ?? UNKNOWN_FOOTPRINT),
        ),
        area: singleAreaOf(lead.areas),
      });
      for (const member of run.slice(1)) absorbed.add(member.workId);
    }
  }

  return candidates
    .filter((c) => !absorbed.has(c.workId))
    .map((c) => batchedByLead.get(c.workId) ?? soloGroup(c));
}
