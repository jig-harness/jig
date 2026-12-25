// Scope: deterministic priority-lane and objective ranking ported from v0.442.5
// (`plugin/shared/priorities/ranker.ts`, `lanes.ts`, `week.ts`, `priorities-order.ts`).
// Pure: no I/O, no wall clock, identical inputs produce identical ordering.
import { carriedLabel } from "../../../../../plugin/shared/pr-labels/projection.ts";
import {
  type LaneEpochs,
  type ObjectiveSpec,
  type PriorityLane,
  type RankingPolicy,
  type UnallocatedFilter,
  type UnallocatedPolicy,
  WEIGHTED_LANES,
  type WeightedLane,
  type WeekCharge,
  type WeekState,
} from "./types.ts";

const EPSILON = 1e-9;

/** Default lane weights from v0.442.5 (`plugin/shared/priorities/lanes.ts`). */
export const DEFAULT_WEIGHTS: Readonly<Record<WeightedLane, number>> = {
  "bug-other": 15,
  core: 50,
  tactical: 25,
  peripheral: 10,
};

export function isWeightedLane(lane: string): lane is WeightedLane {
  return (WEIGHTED_LANES as readonly string[]).includes(lane);
}

/** Drop floating-point noise below a millionth of a start. */
export function cleanNumber(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function positiveWeight(value: number | null | undefined): number {
  return value !== null &&
    value !== undefined &&
    Number.isFinite(value) &&
    value > 0
    ? value
    : 0;
}

/** Normalized shares of weighted lanes; non-positive, non-finite or null weight has share 0 (out of rotation). */
export function laneShares(
  weights: Readonly<Record<WeightedLane, number | null>>,
): Record<WeightedLane, number> {
  const clamped = {} as Record<WeightedLane, number>;
  let total = 0;
  for (const lane of WEIGHTED_LANES) {
    const w = positiveWeight(weights[lane]);
    clamped[lane] = w;
    total += w;
  }
  const out = {} as Record<WeightedLane, number>;
  for (const lane of WEIGHTED_LANES) {
    out[lane] = total > 0 ? clamped[lane] / total : 0;
  }
  return out;
}

/** One ready pickup candidate entering ranking. */
export interface RankCandidate {
  readonly workId: string;
  readonly repo: string;
  readonly itemId: string;
  readonly priority?: number | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly lane?: PriorityLane | "unallocated" | "excluded" | undefined;
  readonly objectiveId?: string | undefined;
  readonly objectiveIndex?: number | undefined;
  readonly epicPosition?: number | undefined;
  readonly dispatched?: boolean | undefined;
}

export interface RankedItem {
  readonly workId: string;
  readonly lane: PriorityLane | "unallocated";
  readonly objective: string | null;
  readonly position: number;
  readonly reason: string;
}

export interface RankingWithheld {
  readonly workId: string;
  readonly code: "lane-paused" | "unallocated-held";
  readonly lane: WeightedLane | "unallocated";
  readonly detail: string;
}

export interface RankingResult {
  readonly ordered: readonly RankedItem[];
  readonly withheld: readonly RankingWithheld[];
  readonly pausedLanes: ReadonlySet<WeightedLane>;
}

interface Counters {
  N: number;
  p: number;
  e: number;
  d0: number;
  startN: Readonly<Partial<Record<WeightedLane, number>>>;
  n: Record<WeightedLane, number>;
  nObjective: Map<string, number>;
}

function isWeightedCharge(charge: WeekCharge): boolean {
  return isWeightedLane(charge.lane);
}

function buildCounters(week: WeekState, epochs: LaneEpochs): Counters {
  const startN = epochs.startN;
  const n: Record<WeightedLane, number> = {
    core: 0,
    tactical: 0,
    peripheral: 0,
    "bug-other": 0,
  };
  const nObjective = new Map<string, number>();
  let N = 0;
  let p = 0;
  let e = 0;
  for (const charge of week.charges) {
    if (!isWeightedCharge(charge)) continue;
    const lane = charge.lane as WeightedLane;
    if (N >= (startN[lane] ?? 0)) {
      n[lane] += 1;
      if (charge.objective !== null) {
        nObjective.set(
          charge.objective,
          (nObjective.get(charge.objective) ?? 0) + 1,
        );
      }
    }
    if (lane === "peripheral") p += 1;
    e += charge.peripheralShare;
    N += 1;
  }
  return { N, p, e, d0: week.d0, startN, n, nObjective };
}

function advanceCounters(
  state: Counters,
  lane: WeightedLane,
  objective: string | null,
  peripheralShare: number,
): void {
  state.N += 1;
  state.n[lane] += 1;
  if (objective !== null) {
    state.nObjective.set(objective, (state.nObjective.get(objective) ?? 0) + 1);
  }
  state.e += peripheralShare;
  if (lane === "peripheral") state.p += 1;
}

function chooseLane(
  readyLanes: readonly WeightedLane[],
  shares: Readonly<Record<WeightedLane, number>>,
  state: Counters,
  owed: number,
): { readonly lane: WeightedLane; readonly reason: string } {
  const floorOwed = owed >= 1 - EPSILON;
  if (floorOwed && readyLanes.includes("peripheral")) {
    return { lane: "peripheral", reason: "owed a whole start" };
  }
  let best: WeightedLane = readyLanes[0] as WeightedLane;
  let bestDeficit = Number.NEGATIVE_INFINITY;
  for (const lane of readyLanes) {
    const deficit =
      shares[lane] * (state.N - (state.startN[lane] ?? 0) + 1) - state.n[lane];
    if (deficit > bestDeficit + EPSILON) {
      best = lane;
      bestDeficit = deficit;
    }
  }
  const detail = `largest deficit, ${cleanNumber(bestDeficit)}`;
  return floorOwed
    ? {
        lane: best,
        reason: `floor owed, no peripheral work ready: lent; ${detail}`,
      }
    : { lane: best, reason: detail };
}

/** The share of each objective of one lane. Those without one split the rest. */
export function objectiveShares(
  laneObjectives: readonly ObjectiveSpec[],
): Map<string, number> {
  let explicitSum = 0;
  let unsharedCount = 0;
  for (const spec of laneObjectives) {
    if (spec.share === undefined) unsharedCount += 1;
    else explicitSum += spec.share;
  }
  const defaultShare =
    unsharedCount > 0 ? Math.max(0, 1 - explicitSum) / unsharedCount : 0;
  const map = new Map<string, number>();
  for (const spec of laneObjectives) {
    map.set(spec.id, spec.share ?? defaultShare);
  }
  return map;
}

/** What the choice within a lane needs to know of an entry. */
type Placed = Pick<RankCandidate, "objectiveId">;

function selectObjective(
  lane: WeightedLane,
  pool: readonly Placed[],
  state: Counters,
  objectives: readonly ObjectiveSpec[],
): { readonly chosen: string | null; readonly why: string } {
  const laneSpecs = objectives.filter((spec) => spec.lane === lane);
  if (laneSpecs.length === 0) return { chosen: null, why: "" };
  const shareMap = objectiveShares(laneSpecs);
  const availableIds = new Set(
    pool
      .map((c) => c.objectiveId)
      .filter((id): id is string => id !== undefined),
  );
  const readySpecs = laneSpecs.filter((spec) => availableIds.has(spec.id));
  if (readySpecs.length === 0) return { chosen: null, why: "" };
  let winner: string | null = null;
  let topDeficit = Number.NEGATIVE_INFINITY;
  const nextLaneCount = state.n[lane] + 1;
  for (const spec of readySpecs) {
    const share = shareMap.get(spec.id) ?? 0;
    const deficit =
      share * nextLaneCount - (state.nObjective.get(spec.id) ?? 0);
    if (deficit > EPSILON && deficit > topDeficit + EPSILON) {
      winner = spec.id;
      topDeficit = deficit;
    }
  }
  if (winner !== null) return { chosen: winner, why: "" };
  const fallback = readySpecs[0] as ObjectiveSpec;
  return {
    chosen: fallback.id,
    why: `; lent to ${fallback.id} in record order`,
  };
}

/** A number, a key that ends in one (`KEY-12`), or anything else. */
function idParts(
  id: string,
): readonly [kind: number, prefix: string, value: number] {
  const [, prefix = "", digits] = /^(.*-)?(\d+)$/.exec(id) ?? [];
  return digits === undefined
    ? [2, id, 0]
    : [prefix === "" ? 0 : 1, prefix, Number(digits)];
}

/** Strict total order for item keys: numbers by value, then keys that end in a number by prefix and value, then all others by their text. */
export function compareIds(a: string, b: string): number {
  const [kindA, prefixA, valueA] = idParts(a);
  const [kindB, prefixB, valueB] = idParts(b);
  if (kindA !== kindB) return kindA - kindB;
  if (prefixA !== prefixB) return prefixA < prefixB ? -1 : 1;
  return valueA - valueB || (a < b ? -1 : a > b ? 1 : 0);
}

function compareCandidatesByKey(a: RankCandidate, b: RankCandidate): number {
  return (
    (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) ||
    compareIds(a.itemId, b.itemId) ||
    (a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0)
  );
}

function priorityValue(priority: number | undefined): number {
  return priority !== undefined && priority >= 1 && priority <= 4
    ? priority
    : 5;
}

/** Infer default lane when caller did not pre-classify an item. */
export function inferLane(
  candidate: RankCandidate,
): PriorityLane | "unallocated" | "excluded" {
  if (candidate.lane !== undefined) return candidate.lane;
  if (candidate.priority === 1) return "urgent";
  const isBug = (candidate.labels ?? []).some((l) => l.toLowerCase() === "bug");
  if (isBug && candidate.priority === 2) return "bug-high";
  if (isBug) return "bug-other";
  return "unallocated";
}

function orderLanePool(
  lane: PriorityLane | "unallocated",
  pool: readonly RankCandidate[],
): RankCandidate[] {
  if (lane === "urgent" || lane === "bug-high") {
    return [...pool].sort(compareCandidatesByKey);
  }
  if (lane === "bug-other" || lane === "unallocated") {
    return [...pool].sort(
      (a, b) =>
        priorityValue(a.priority) - priorityValue(b.priority) ||
        compareCandidatesByKey(a, b),
    );
  }
  return [...pool].sort(
    (a, b) =>
      (a.objectiveIndex ?? Number.MAX_SAFE_INTEGER) -
        (b.objectiveIndex ?? Number.MAX_SAFE_INTEGER) ||
      (a.epicPosition ?? Number.MAX_SAFE_INTEGER) -
        (b.epicPosition ?? Number.MAX_SAFE_INTEGER) ||
      priorityValue(a.priority) - priorityValue(b.priority) ||
      compareCandidatesByKey(a, b),
  );
}

const LEVELS = ["Urgent", "High", "Medium", "Low"];
const DISPATCH = "; a dispatch of the issue still starts it";

/** What a filter asks of work in no objective, in words. */
export const filterText = ({ labels, priority }: UnallocatedFilter) =>
  [
    ...(labels ? [`a label of ${labels.join(", ")}`] : []),
    ...(priority ? [`priority ${LEVELS[priority - 1]} or higher`] : []),
  ].join(" and ");

function unallocatedHoldReason(
  policy: UnallocatedPolicy,
  candidate: RankCandidate,
): string | null {
  if (policy === "start" || candidate.dispatched === true) return null;
  if (policy === "hold-unless-urgent" && candidate.priority === 1) return null;
  if (typeof policy === "string")
    return `unallocated work is held by policy (${policy})${DISPATCH}`;
  const { labels, priority } = policy;
  const labelled =
    labels === undefined ||
    labels.some((label) => carriedLabel(candidate.labels, label) !== undefined);
  const urgent =
    priority === undefined ||
    (candidate.priority !== undefined && candidate.priority <= priority);
  if (labelled && urgent) return null;
  return `unallocated work starts here only with ${filterText(policy)}${DISPATCH}`;
}

function rankUnenforced(candidates: readonly RankCandidate[]): RankingResult {
  const ordered = [...candidates]
    .sort(
      (a, b) =>
        priorityValue(a.priority) - priorityValue(b.priority) ||
        compareCandidatesByKey(a, b),
    )
    .map((item, idx): RankedItem => {
      const lane = inferLane(item);
      return {
        workId: item.workId,
        lane: lane === "excluded" ? "unallocated" : lane,
        objective: item.objectiveId ?? null,
        position: idx + 1,
        reason: "priority order",
      };
    });
  return { ordered, withheld: [], pausedLanes: new Set() };
}

function partitionCandidates(
  candidates: readonly RankCandidate[],
  pausedLanes: ReadonlySet<WeightedLane>,
  unallocatedPolicy: UnallocatedPolicy,
): {
  readonly pools: Map<PriorityLane | "unallocated", RankCandidate[]>;
  readonly withheld: RankingWithheld[];
} {
  const pools = new Map<PriorityLane | "unallocated", RankCandidate[]>();
  const withheld: RankingWithheld[] = [];
  const addToPool = (
    lane: PriorityLane | "unallocated",
    item: RankCandidate,
  ) => {
    const list = pools.get(lane) ?? [];
    list.push(item);
    pools.set(lane, list);
  };

  for (const candidate of candidates) {
    const lane = inferLane(candidate);
    if (isWeightedLane(lane) && pausedLanes.has(lane)) {
      withheld.push({
        workId: candidate.workId,
        code: "lane-paused",
        lane,
        detail: `lane ${lane} is out of rotation (weight 0 or unreadable)${DISPATCH}`,
      });
      continue;
    }
    if (lane === "excluded" || lane === "unallocated") {
      const reason = unallocatedHoldReason(unallocatedPolicy, candidate);
      if (reason !== null) {
        withheld.push({
          workId: candidate.workId,
          code: "unallocated-held",
          lane: "unallocated",
          detail: reason,
        });
      } else {
        addToPool("unallocated", candidate);
      }
      continue;
    }
    addToPool(lane, candidate);
  }

  for (const [lane, pool] of pools) pools.set(lane, orderLanePool(lane, pool));
  return { pools, withheld };
}

function takeFromPool<T extends Placed>(
  lane: WeightedLane,
  pool: T[],
  state: Counters,
  objectives: readonly ObjectiveSpec[],
): { readonly item: T | undefined; readonly why: string } {
  if (lane === "bug-other") return { item: pool.shift(), why: "" };
  const picked = selectObjective(lane, pool, state, objectives);
  const index =
    picked.chosen === null
      ? 0
      : Math.max(
          0,
          pool.findIndex((item) => item.objectiveId === picked.chosen),
        );
  return { item: pool.splice(index, 1)[0], why: picked.why };
}

function drainWeightedLanes(
  pools: Map<PriorityLane | "unallocated", RankCandidate[]>,
  shares: Readonly<Record<WeightedLane, number>>,
  policy: RankingPolicy,
  push: (
    item: RankCandidate,
    lane: PriorityLane | "unallocated",
    reason: string,
  ) => void,
): void {
  const state = buildCounters(policy.week, policy.epochs);
  const objectives = policy.objectives ?? [];
  for (;;) {
    const readyLanes = WEIGHTED_LANES.filter(
      (lane) => shares[lane] > 0 && (pools.get(lane)?.length ?? 0) > 0,
    );
    if (readyLanes.length === 0) break;
    const owed = state.d0 + state.e + shares.peripheral - state.p;
    const pick = chooseLane(readyLanes, shares, state, owed);
    const pool = pools.get(pick.lane) ?? [];
    const { item, why } = takeFromPool(pick.lane, pool, state, objectives);
    if (item === undefined) break;
    push(
      item,
      pick.lane,
      `${pick.reason} (N ${state.N}, P ${state.p}, owed ${cleanNumber(owed)})${why}`,
    );
    advanceCounters(
      state,
      pick.lane,
      item.objectiveId ?? null,
      shares.peripheral,
    );
  }
}

/**
 * Rank ready candidates using v0.442.5 rules:
 * urgent -> bug-high -> weighted lanes (with peripheral floor + objective deficit) -> unallocated.
 */
export function rankItems(
  candidates: readonly RankCandidate[],
  policy: RankingPolicy | undefined,
): RankingResult {
  if (policy === undefined || !policy.enforce)
    return rankUnenforced(candidates);
  const shares = laneShares(policy.weights);
  const pausedLanes = new Set<WeightedLane>(
    WEIGHTED_LANES.filter((lane) => shares[lane] === 0),
  );
  const { pools, withheld } = partitionCandidates(
    candidates,
    pausedLanes,
    policy.unallocatedPolicy ?? "start",
  );
  const ordered: RankedItem[] = [];
  const push = (
    item: RankCandidate,
    lane: PriorityLane | "unallocated",
    reason: string,
  ) => {
    ordered.push({
      workId: item.workId,
      lane,
      objective: item.objectiveId ?? null,
      position: ordered.length + 1,
      reason,
    });
  };
  for (const item of pools.get("urgent") ?? []) {
    push(item, "urgent", "Urgent: first; not counted in N");
  }
  for (const item of pools.get("bug-high") ?? []) {
    push(
      item,
      "bug-high",
      "High bug: ahead of weighted lanes; not counted in N",
    );
  }
  drainWeightedLanes(pools, shares, policy, push);
  for (const item of pools.get("unallocated") ?? []) {
    push(item, "unallocated", "after ranked work, unallocated");
  }
  return { ordered, withheld, pausedLanes };
}

function chargeEntry(
  state: Counters,
  lane: WeightedLane,
  charged: number | readonly WeightedLane[],
  objective: string | null,
  peripheralShare: number,
): void {
  if (typeof charged === "number") {
    for (let k = Math.max(1, charged); k > 0; k--) {
      advanceCounters(state, lane, objective, peripheralShare);
    }
    return;
  }
  const lanes = charged.length === 0 ? [lane] : charged;
  for (const own of lanes) advanceCounters(state, own, null, peripheralShare);
}

/**
 * Interleave already-ordered per-lane queues across repositories by deficit and
 * peripheral floor, and within a lane by the deficit of the policy's objectives,
 * charging multi-member batches once per member.
 */
export function weightedWalk<T extends Placed>(
  queues: ReadonlyMap<WeightedLane, readonly T[]>,
  policy: Pick<RankingPolicy, "weights" | "week" | "epochs" | "objectives">,
  starts: (entry: T) => number | readonly WeightedLane[] = () => 1,
): T[] {
  const shares = laneShares(policy.weights);
  const state = buildCounters(policy.week, policy.epochs);
  const left = new Map<WeightedLane, T[]>(
    WEIGHTED_LANES.map((lane) => [lane, [...(queues.get(lane) ?? [])]]),
  );
  const out: T[] = [];
  for (;;) {
    const readyLanes = WEIGHTED_LANES.filter(
      (lane) => shares[lane] > 0 && (left.get(lane)?.length ?? 0) > 0,
    );
    if (readyLanes.length === 0) break;
    const owed = state.d0 + state.e + shares.peripheral - state.p;
    const { lane } = chooseLane(readyLanes, shares, state, owed);
    const { item: entry } = takeFromPool(
      lane,
      left.get(lane) ?? [],
      state,
      policy.objectives ?? [],
    );
    if (entry === undefined) break;
    out.push(entry);
    chargeEntry(
      state,
      lane,
      starts(entry),
      entry.objectiveId ?? null,
      shares.peripheral,
    );
  }
  return out;
}
