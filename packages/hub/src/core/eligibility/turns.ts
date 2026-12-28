// Scope: fair cross-repository turn-sharing ported from v0.442.5
// (`plugin/dispatch/lib/apply-order.ts`, `weighted-turn.ts`, `ranker.ts#weightedWalk`).
// Pure and deterministic: prevents a large backlog in one repository or launch
// group from starving other repositories.
import { isWeightedLane, laneShares, weightedWalk } from "./ranking.ts";
import {
  type PriorityLane,
  type RankingPolicy,
  type TurnState,
  type UnallocatedPolicy,
  WEIGHTED_LANES,
  type WeightedLane,
  type WorkActionKind,
} from "./types.ts";

export type LaunchGroup = "drives" | "background";

export interface TurnOffer {
  readonly workId: string;
  readonly repo: string;
  readonly actionKind: WorkActionKind;
  readonly lane: PriorityLane | "unallocated";
  readonly objectiveId?: string | undefined;
  readonly memberCount: number;
  readonly expedited: boolean;
  readonly dispatched?: boolean | undefined;
}

export interface HostTurnWithheld<T extends TurnOffer> {
  readonly offer: T;
  readonly code: "lane-paused" | "unallocated-held";
  readonly lane: WeightedLane | "unallocated";
  readonly detail: string;
}

/** Whether an action belongs to the `drives` (PR follow-through) or `background` (pickup) group. */
export function launchGroupOf(actionKind: WorkActionKind): LaunchGroup {
  return actionKind === "pickup" ? "background" : "drives";
}

/** Van der Corput radical inverse in [0, 1) for deterministic fractional-weight turn-sharing. */
function vanDerCorput(position: number): number {
  let fraction = 0;
  let place = 0.5;
  let n = position;
  while (n > 0) {
    fraction += (n % 2) * place;
    n = Math.floor(n / 2);
    place /= 2;
  }
  return fraction;
}

/** Rotate a list of repository names by `turnIndex` (from `apply-order.ts`). */
export function rotateRepositories(
  repos: readonly string[],
  turnIndex: number,
): string[] {
  if (repos.length < 2) return [...repos];
  const start = Math.floor(Math.max(0, turnIndex) / 2) % repos.length;
  return [...repos.slice(start), ...repos.slice(0, start)];
}

/** Launch group order for `turnIndex`: even leads with `drives`, odd leads with `background`. */
export function launchGroupOrder(turnIndex: number): readonly LaunchGroup[] {
  return Math.max(0, turnIndex) % 2 === 0
    ? ["drives", "background"]
    : ["background", "drives"];
}

function repoWeightOf(
  weights: Readonly<Record<string, number>>,
  repo: string,
): number {
  const w = weights[repo];
  return w !== undefined && Number.isFinite(w) && w > 0 ? w : 1;
}

function selectWeightedRepo(
  activeRepos: readonly string[],
  activeWeights: readonly number[],
  launchCounts: Readonly<Record<string, number>>,
): string {
  const cohortOrdinal = activeRepos.reduce(
    (sum, repo) => sum + (launchCounts[repo] ?? 0),
    0,
  );
  const largest = Math.max(...activeWeights);
  const total = activeWeights.reduce((sum, w) => sum + w / largest, 0);
  let cursor = vanDerCorput(cohortOrdinal + 1) * total;
  for (let i = 0; i < activeRepos.length; i++) {
    cursor -= (activeWeights[i] as number) / largest;
    if (cursor < 0) return activeRepos[i] as string;
  }
  return activeRepos[activeRepos.length - 1] as string;
}

function nextRoundRobinIndex(
  orderedRepos: readonly string[],
  queuesByRepo: ReadonlyMap<string, readonly unknown[]>,
  startCursor: number,
): number {
  const len = orderedRepos.length;
  for (let offset = 0; offset < len; offset++) {
    const idx = (startCursor + offset) % len;
    const repo = orderedRepos[idx] as string;
    if ((queuesByRepo.get(repo)?.length ?? 0) > 0) return idx;
  }
  return -1;
}

function interleaveByRepository<T extends TurnOffer>(
  orderedRepos: readonly string[],
  queuesByRepo: Map<string, T[]>,
  weights: Readonly<Record<string, number>>,
  launchCounts: Record<string, number>,
): T[] {
  const out: T[] = [];
  let rrCursor = 0;
  for (;;) {
    const activeRepos = orderedRepos.filter(
      (repo) => (queuesByRepo.get(repo)?.length ?? 0) > 0,
    );
    if (activeRepos.length === 0) break;
    const activeWeights = activeRepos.map((repo) =>
      repoWeightOf(weights, repo),
    );
    const firstWeight = activeWeights[0] as number;
    const equalWeights = activeWeights.every(
      (w) => Math.abs(w - firstWeight) < 1e-9,
    );

    let chosenRepo: string;
    if (equalWeights) {
      const idx = nextRoundRobinIndex(orderedRepos, queuesByRepo, rrCursor);
      if (idx < 0) break;
      chosenRepo = orderedRepos[idx] as string;
      rrCursor = (idx + 1) % orderedRepos.length;
    } else {
      chosenRepo = selectWeightedRepo(activeRepos, activeWeights, launchCounts);
    }

    const next = queuesByRepo.get(chosenRepo)?.shift();
    if (next === undefined) break;
    out.push(next);
    launchCounts[chosenRepo] = (launchCounts[chosenRepo] ?? 0) + 1;
  }
  return out;
}

function buildRepoQueues<T extends TurnOffer>(
  orderedRepos: readonly string[],
  items: readonly T[],
): Map<string, T[]> {
  const queues = new Map<string, T[]>(orderedRepos.map((repo) => [repo, []]));
  for (const item of items) {
    const list = queues.get(item.repo);
    if (list !== undefined) list.push(item);
    else queues.set(item.repo, [item]);
  }
  return queues;
}

function hostWithholdReason<T extends TurnOffer>(
  item: T,
  pausedLanes: ReadonlySet<WeightedLane>,
  unallocatedPolicy: UnallocatedPolicy,
): HostTurnWithheld<T> | null {
  if (
    !item.expedited &&
    isWeightedLane(item.lane) &&
    pausedLanes.has(item.lane)
  ) {
    return {
      offer: item,
      code: "lane-paused",
      lane: item.lane,
      detail: `lane ${item.lane} is out of rotation (weight 0 or unreadable)`,
    };
  }
  if (
    item.lane === "unallocated" &&
    item.dispatched !== true &&
    (unallocatedPolicy === "hold" ||
      (unallocatedPolicy === "hold-unless-urgent" && !item.expedited))
  ) {
    return {
      offer: item,
      code: "unallocated-held",
      lane: "unallocated",
      detail: `unallocated work is held by policy (${unallocatedPolicy})`,
    };
  }
  return null;
}

/** How many starts of other repositories a repository with ready work waits
 * for at most: the one after them is its own. Shares and lanes decide the
 * rest. */
export const MAX_STARTS_WAITED = 4;

/** The best offer of each repository that waited its most first, the one that
 * waited longest ahead; then the order as it was. */
function withDueTurns<T extends TurnOffer>(
  ordered: readonly T[],
  repos: readonly string[],
  waited: Readonly<Record<string, number>>,
): T[] {
  const due = repos
    .filter((repo) => (waited[repo] ?? 0) >= MAX_STARTS_WAITED)
    .flatMap((repo) => ordered.find((offer) => offer.repo === repo) ?? [])
    .sort((a, b) => (waited[b.repo] ?? 0) - (waited[a.repo] ?? 0));
  return [...due, ...ordered.filter((offer) => !due.includes(offer))];
}

function interleaveHostPrioritized<T extends TurnOffer>(
  orderedRepos: readonly string[],
  items: readonly T[],
  hostRanking: RankingPolicy,
  weights: Readonly<Record<string, number>>,
  launchCounts: Record<string, number>,
): { readonly ordered: T[]; readonly withheld: HostTurnWithheld<T>[] } {
  const shares = laneShares(hostRanking.weights);
  const pausedLanes = new Set<WeightedLane>(
    WEIGHTED_LANES.filter((lane) => shares[lane] === 0),
  );
  const unallocatedPolicy = hostRanking.unallocatedPolicy ?? "start";
  const kept: T[] = [];
  const withheld: HostTurnWithheld<T>[] = [];
  for (const item of items) {
    const held = hostWithholdReason(item, pausedLanes, unallocatedPolicy);
    if (held !== null) withheld.push(held);
    else kept.push(item);
  }

  const byLane = (filter: (item: T) => boolean): T[] =>
    interleaveByRepository(
      orderedRepos,
      buildRepoQueues(orderedRepos, kept.filter(filter)),
      weights,
      launchCounts,
    );

  const urgent = byLane((i) => i.lane === "urgent" || i.expedited);
  const urgentIds = new Set(urgent.map((i) => i.workId));
  const bugHigh = byLane(
    (i) => !urgentIds.has(i.workId) && i.lane === "bug-high",
  );
  const weightedQueues = new Map<WeightedLane, T[]>(
    WEIGHTED_LANES.map((lane) => [
      lane,
      byLane((i) => !urgentIds.has(i.workId) && i.lane === lane),
    ]),
  );
  const weighted = weightedWalk(
    weightedQueues,
    hostRanking,
    (entry) => entry.memberCount,
  );
  const unallocated = byLane(
    (i) =>
      !urgentIds.has(i.workId) &&
      i.lane !== "bug-high" &&
      !isWeightedLane(i.lane),
  );
  return {
    ordered: withDueTurns(
      [...urgent, ...bugHigh, ...weighted, ...unallocated],
      orderedRepos,
      hostRanking.startsWaited ?? {},
    ),
    withheld,
  };
}

/**
 * Order eligible offers across repositories with fair turn-sharing and return
 * the ordered offers, any offers withheld by `hostRanking`, and the next `TurnState`.
 */
export function orderAcrossRepositories<T extends TurnOffer>(input: {
  readonly offers: readonly T[];
  readonly repoOrder: readonly string[];
  readonly repoWeights?: Readonly<Record<string, number>> | undefined;
  readonly turnState?: TurnState | undefined;
  readonly hostRanking?: RankingPolicy | undefined;
}): {
  readonly ordered: T[];
  readonly withheld: HostTurnWithheld<T>[];
  readonly nextTurnState: TurnState;
} {
  const turnIndex = input.turnState?.turnIndex ?? 0;
  const launchCounts: Record<string, number> = {
    ...(input.turnState?.repoLaunchCount ?? {}),
  };
  const weights = input.repoWeights ?? {};
  // Include any offer's repo missing from `repoOrder` so no offer is dropped.
  const uniqueRepos = [
    ...new Set([...input.repoOrder, ...input.offers.map((o) => o.repo)]),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const rotatedRepos = rotateRepositories(uniqueRepos, turnIndex);

  const ordered: T[] = [];
  const withheld: HostTurnWithheld<T>[] = [];
  for (const group of launchGroupOrder(turnIndex)) {
    const groupOffers = input.offers.filter(
      (offer) => launchGroupOf(offer.actionKind) === group,
    );
    if (groupOffers.length === 0) continue;
    if (group === "background" && input.hostRanking?.enforce === true) {
      const res = interleaveHostPrioritized(
        rotatedRepos,
        groupOffers,
        input.hostRanking,
        weights,
        launchCounts,
      );
      ordered.push(...res.ordered);
      withheld.push(...res.withheld);
    } else {
      const interleaved = interleaveByRepository(
        rotatedRepos,
        buildRepoQueues(rotatedRepos, groupOffers),
        weights,
        launchCounts,
      );
      const waited = input.hostRanking?.startsWaited;
      ordered.push(
        ...(group === "background" && waited
          ? withDueTurns(interleaved, rotatedRepos, waited)
          : interleaved),
      );
    }
  }
  return {
    ordered,
    withheld,
    nextTurnState: {
      turnIndex: ordered.length > 0 ? turnIndex + 1 : turnIndex,
      repoLaunchCount: launchCounts,
    },
  };
}
