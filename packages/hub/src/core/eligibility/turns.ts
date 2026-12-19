// Scope: fair cross-repository turn-sharing ported from v0.442.5
// (`plugin/dispatch/lib/apply-order.ts`, `weighted-turn.ts`, `ranker.ts#weightedWalk`).
// Pure and deterministic: prevents a large backlog in one repository or launch
// group from starving other repositories.
import { isWeightedLane, weightedWalk } from "./ranking.ts";
import {
  type PriorityLane,
  type RankingPolicy,
  type TurnState,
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
  readonly memberCount: number;
  readonly expedited: boolean;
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

function pickNextRepo(
  activeRepos: readonly string[],
  weights: Readonly<Record<string, number>>,
  launchCounts: Readonly<Record<string, number>>,
  rrCursor: number,
): { readonly repo: string; readonly usedRoundRobin: boolean } {
  const activeWeights = activeRepos.map((repo) => repoWeightOf(weights, repo));
  const firstWeight = activeWeights[0] as number;
  if (activeWeights.every((w) => Math.abs(w - firstWeight) < 1e-9)) {
    return {
      repo: activeRepos[rrCursor % activeRepos.length] as string,
      usedRoundRobin: true,
    };
  }
  return {
    repo: selectWeightedRepo(activeRepos, activeWeights, launchCounts),
    usedRoundRobin: false,
  };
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
    const picked = pickNextRepo(activeRepos, weights, launchCounts, rrCursor);
    if (picked.usedRoundRobin) rrCursor += 1;
    const next = queuesByRepo.get(picked.repo)?.shift();
    if (next === undefined) break;
    out.push(next);
    launchCounts[picked.repo] = (launchCounts[picked.repo] ?? 0) + 1;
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

function interleaveHostPrioritized<T extends TurnOffer>(
  orderedRepos: readonly string[],
  items: readonly T[],
  hostRanking: RankingPolicy,
  weights: Readonly<Record<string, number>>,
  launchCounts: Record<string, number>,
): T[] {
  const byLane = (filter: (item: T) => boolean): T[] =>
    interleaveByRepository(
      orderedRepos,
      buildRepoQueues(orderedRepos, items.filter(filter)),
      weights,
      { ...launchCounts },
    );

  const urgent = byLane((i) => i.lane === "urgent");
  const bugHigh = byLane((i) => i.lane === "bug-high");
  const weightedQueues = new Map<WeightedLane, T[]>(
    WEIGHTED_LANES.map((lane) => [lane, byLane((i) => i.lane === lane)]),
  );
  const weighted = weightedWalk(
    weightedQueues,
    hostRanking,
    (entry) => entry.memberCount,
  );
  const unallocated = byLane(
    (i) =>
      i.lane !== "urgent" && i.lane !== "bug-high" && !isWeightedLane(i.lane),
  );
  const result = [...urgent, ...bugHigh, ...weighted, ...unallocated];
  for (const entry of result) {
    launchCounts[entry.repo] = (launchCounts[entry.repo] ?? 0) + 1;
  }
  return result;
}

function orderGroup<T extends TurnOffer>(
  group: LaunchGroup,
  groupOffers: readonly T[],
  rotatedRepos: readonly string[],
  weights: Readonly<Record<string, number>>,
  launchCounts: Record<string, number>,
  hostRanking: RankingPolicy | undefined,
): T[] {
  if (groupOffers.length === 0) return [];
  if (group === "background" && hostRanking?.enforce === true) {
    return interleaveHostPrioritized(
      rotatedRepos,
      groupOffers,
      hostRanking,
      weights,
      launchCounts,
    );
  }
  return interleaveByRepository(
    rotatedRepos,
    buildRepoQueues(rotatedRepos, groupOffers),
    weights,
    launchCounts,
  );
}

/**
 * Order eligible offers across repositories with fair turn-sharing and return
 * the next persisted `TurnState`.
 */
export function orderAcrossRepositories<T extends TurnOffer>(input: {
  readonly offers: readonly T[];
  readonly repoOrder: readonly string[];
  readonly repoWeights?: Readonly<Record<string, number>> | undefined;
  readonly turnState?: TurnState | undefined;
  readonly hostRanking?: RankingPolicy | undefined;
}): { readonly ordered: T[]; readonly nextTurnState: TurnState } {
  const turnIndex = input.turnState?.turnIndex ?? 0;
  const launchCounts: Record<string, number> = {
    ...(input.turnState?.repoLaunchCount ?? {}),
  };
  const weights = input.repoWeights ?? {};
  const uniqueRepos = [...new Set(input.repoOrder)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const rotatedRepos = rotateRepositories(uniqueRepos, turnIndex);
  const ordered: T[] = [];
  for (const group of launchGroupOrder(turnIndex)) {
    const groupOffers = input.offers.filter(
      (offer) => launchGroupOf(offer.actionKind) === group,
    );
    ordered.push(
      ...orderGroup(
        group,
        groupOffers,
        rotatedRepos,
        weights,
        launchCounts,
        input.hostRanking,
      ),
    );
  }
  return {
    ordered,
    nextTurnState: {
      turnIndex: ordered.length > 0 ? turnIndex + 1 : turnIndex,
      repoLaunchCount: launchCounts,
    },
  };
}
