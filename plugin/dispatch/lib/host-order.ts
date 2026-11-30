/**
 * The host-wide start order under the host's `priorities.enforce`
 * ([design](../../../design/priorities-and-overview.md#computed-ranking-proposes-a-shortlist)).
 * Each owned repository's ranking orders its own pickups
 * (`priorities-order.ts`); a host that dispatches several repositories puts
 * them in one order, so each start its capacity allows goes to the pickup
 * that order puts first: every repository's Urgent work, then its High bugs,
 * then the weighted lanes' starts in one walk over every repository's queues
 * (so a tentative start in one repository counts toward the next one's lane
 * choice), then the unallocated and unranked work. Within each part the
 * repositories alternate in this tick's turn order, each keeping its own
 * ranking's order.
 */
import {
  type Lane,
  WEIGHTED_LANES,
  type WeightedLane,
} from "../../shared/priorities/lanes.ts";
import {
  type RankerInput,
  weightedWalk,
} from "../../shared/priorities/ranker.ts";
import type { HostStart, HostTurns, StartTurn } from "./apply-order.ts";
import type { OrderedStart } from "./priorities-order.ts";

/** Every owned repository's enforced starts this tick, and the host's week and epochs the weighted walk counts from. */
export interface HostRanking {
  repos: Array<{ repo: string; starts: readonly OrderedStart[] }>;
  walk: Pick<RankerInput, "weights" | "week" | "epochs">;
}

type Tagged = HostStart & { lane: Lane | "unallocated" };

/** The host's start order, the repositories alternating in `turnOrder` (checkout paths; one it does not name goes last). */
export function hostStartOrder(
  ranking: HostRanking,
  turnOrder: readonly string[],
): HostStart[] {
  const place = (repo: string) => {
    const at = turnOrder.indexOf(repo);
    return at < 0 ? turnOrder.length : at;
  };
  const repos = [...ranking.repos].sort(
    (a, b) => place(a.repo) - place(b.repo),
  );
  const tagged: Tagged[][] = repos.map((r) =>
    r.starts.map((s) => ({ repo: r.repo, target: s.target, lane: s.lane })),
  );
  const part = (keep: (lane: Tagged["lane"]) => boolean) =>
    alternate(tagged.map((list) => list.filter((s) => keep(s.lane))));
  const queues = new Map<WeightedLane, Tagged[]>(
    WEIGHTED_LANES.map((lane) => [lane, part((l) => l === lane)]),
  );
  const walked = weightedWalk(queues, ranking.walk);
  const taken = new Set(walked);
  // A lane out of rotation is withheld before this; any start the walk did not take still keeps its place after it.
  const rest = [...queues.values()].flat().filter((s) => !taken.has(s));
  return [
    ...part((l) => l === "urgent"),
    ...part((l) => l === "bug-high"),
    ...walked,
    ...rest,
    ...part((l) => l === "unallocated"),
  ].map(({ repo, target }) => ({ repo, target }));
}

/** Round robin over the lists, each keeping its own order. */
function alternate<T>(lists: readonly (readonly T[])[]): T[] {
  const out: T[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++)
    for (const list of lists) {
      const item = list[i];
      if (item !== undefined) out.push(item);
    }
  return out;
}

/** The host's turns for the apply phase, bound to the launches through `state`; none without an enforced ranking. */
export function hostTurns(
  ranking: HostRanking | null,
  state: { startTurn?: StartTurn } | null,
): HostTurns | undefined {
  if (ranking === null || state === null) return undefined;
  return {
    order: (repos) => hostStartOrder(ranking, repos),
    bind: (turn) => {
      if (turn === undefined) delete state.startTurn;
      else state.startTurn = turn;
    },
  };
}
