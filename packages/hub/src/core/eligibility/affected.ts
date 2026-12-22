// Scope: incremental refresh for the pure eligibility evaluator. A source event
// names where something changed, the clock names what may have lapsed, and one
// expansion rule adds every work item and duty whose outcome those can move.
//
// Contract: the refresh sees time only through stored state, so after each
// evaluation the Hub must store `nextWaits` and every emitted offer as
// `pendingOffer` on each of its `memberWorkIds`, committing the offer's
// generation as `evaluationGeneration`. An offer not stored this way expires
// unnoticed. Duties need no record: an open one counts whenever time moves.
import { collectRedBaseDuties } from "./gates.ts";
import { defaultExclusiveTargets, exclusiveTargetKey } from "./targets.ts";
import type {
  EligibilityInput,
  Footprint,
  OverlapWait,
  RepoState,
  WorkItemState,
} from "./types.ts";

/** One discrete source, control or timer event triggering targeted re-evaluation. */
export type SourceChangeEvent =
  | {
      readonly kind: "tracker-changed";
      readonly repo: string;
      readonly workId: string;
      readonly itemId: string;
    }
  | {
      readonly kind: "pr-changed";
      readonly repo: string;
      readonly workId: string;
      readonly prNumber: number;
      readonly footprint?: Footprint;
    }
  | {
      readonly kind: "ci-changed";
      readonly repo: string;
      readonly defaultBranch: boolean;
      readonly workId?: string;
    }
  | {
      readonly kind: "control-changed";
      readonly repo: string;
      readonly targetId?: string;
    }
  | {
      readonly kind: "grant-changed";
      readonly repo: string;
    }
  | {
      readonly kind: "fence-changed";
      readonly repo: string;
    }
  | {
      readonly kind: "lease-changed";
      readonly repo: string;
      readonly workId: string;
    }
  | {
      readonly kind: "host-changed";
    }
  | {
      readonly kind: "policy-changed";
      readonly repo?: string;
    }
  | {
      readonly kind: "deadline-reached";
      readonly nowMs: number;
    };

export { isEvaluationCurrent } from "./gates.ts";

/**
 * Every stored instant `evaluateEligibility` compares with the clock for one
 * item. A gate that starts reading another one adds it here.
 */
function instantsOf(
  item: WorkItemState,
  repo: RepoState | undefined,
  defaultDrainMs: number,
): readonly (number | undefined)[] {
  const { activeLease: lease, stall } = item;
  return [
    repo?.hold === true ? repo.holdUntilMs : undefined,
    item.hold === true ? item.holdUntilMs : undefined,
    lease && lease.expiresAtMs + (lease.drainMarginMs ?? defaultDrainMs),
    item.pendingOffer?.expiresAtMs,
    stall && stall.idleSinceMs + stall.stalledAfterMs,
  ];
}

/**
 * Whether the item has a time-bound value no stored instant states: a patience
 * or promotion deadline depends on the pickups placed ahead of it, and an
 * emitted notice duty expires without leaving a record.
 */
function hasUnstatedInstant(
  item: WorkItemState,
  wait: OverlapWait | undefined,
): boolean {
  const waiting =
    item.state === "ready" && wait !== undefined && wait.promotedMs === null;
  const asking =
    item.question !== undefined &&
    item.answer === undefined &&
    item.questionAlreadyAsked !== true;
  const stalling =
    item.stall !== undefined &&
    !item.stall.retryAllowed &&
    item.stall.noticeAlreadySent !== true;
  return waiting || asking || stalling;
}

type RefreshState = Pick<
  EligibilityInput,
  | "nowMs"
  | "items"
  | "repos"
  | "overlapWaits"
  | "limits"
  | "heldTargets"
  | "hostRanking"
>;

/** Where an event changed something, before expansion to competitors. */
interface ChangeSeed {
  readonly repos: readonly string[];
  /** Work named or due, refreshed even when it is no longer listed. */
  readonly workIds: readonly string[];
}

function everything(state: RefreshState): ChangeSeed {
  return {
    repos: state.repos.map((r) => r.repo),
    workIds: state.items.map((item) => item.workId),
  };
}

/** Open red-base duties: repository work that no item carries. */
function redBaseDuties(state: RefreshState) {
  return collectRedBaseDuties(state.repos, {
    nowMs: state.nowMs,
    hubUp: true,
    fleetState: "running",
    offerTtlMs: 0,
  });
}

/** What may have lapsed while the clock moved from `fromMs` to `toMs`. */
function timeSeed(
  state: RefreshState,
  fromMs: number,
  toMs: number,
): ChangeSeed {
  if (toMs <= fromMs) return { repos: [], workIds: [] };
  const repoByName = new Map(state.repos.map((r) => [r.repo, r]));
  const drainMs = state.limits?.defaultDrainMarginMs ?? 60_000;
  const lapsed = state.items.filter(
    (item) =>
      item.state !== "done" &&
      (hasUnstatedInstant(item, state.overlapWaits?.[item.workId]) ||
        instantsOf(item, repoByName.get(item.repo), drainMs).some(
          (at) => at !== undefined && at > fromMs && at <= toMs,
        )),
  );
  return {
    repos: [...lapsed, ...redBaseDuties(state)].map((x) => x.repo),
    workIds: lapsed.map((item) => item.workId),
  };
}

/** A repository-wide change, or every repository when the event names none. */
function repoSeed(state: RefreshState, repo: string | undefined): ChangeSeed {
  return repo === undefined
    ? everything(state)
    : { repos: [repo], workIds: [] };
}

function workSeed(repo: string, workId: string): ChangeSeed {
  return { repos: [repo], workIds: [workId] };
}

function seedOf(state: RefreshState, event: SourceChangeEvent): ChangeSeed {
  switch (event.kind) {
    case "tracker-changed":
    case "pr-changed":
    case "lease-changed":
      return workSeed(event.repo, event.workId);
    case "ci-changed":
      return event.defaultBranch || event.workId === undefined
        ? repoSeed(state, event.repo)
        : workSeed(event.repo, event.workId);
    case "control-changed":
    case "grant-changed":
    case "fence-changed":
    case "policy-changed":
      return repoSeed(state, event.repo);
    case "host-changed":
      return everything(state);
    case "deadline-reached":
      return { repos: [], workIds: [] };
  }
}

/**
 * Whether a change in one repository can reorder offers elsewhere without a
 * shared exclusive target linking them: a global cap makes repositories compete
 * for slots, while unequal turn weights and enforced host ranking make their
 * turn order depend on what every other repository has queued.
 */
function couplesAllRepos(state: RefreshState): boolean {
  return (
    state.limits?.maxOffers !== undefined ||
    state.hostRanking?.enforce === true ||
    new Set(state.repos.map((r) => r.turnWeight ?? 1)).size > 1
  );
}

/** Exclusive-target keys each work item competes for in any of the states. */
function competingKeys(states: readonly RefreshState[]): Map<string, string[]> {
  const keys = new Map<string, string[]>();
  for (const item of states.flatMap((s) => s.items)) {
    const list = keys.get(item.workId) ?? [];
    list.push(...defaultExclusiveTargets(item).map(exclusiveTargetKey));
    keys.set(item.workId, list);
  }
  // An attempt or reserved effect can hold targets beyond its item's own.
  for (const held of states.flatMap((s) => s.heldTargets ?? [])) {
    keys.get(held.holderWorkId)?.push(exclusiveTargetKey(held.target));
  }
  return keys;
}

/** The seeded repositories and every repository chained to them by a target. */
function linkedRepos(
  states: readonly RefreshState[],
  items: readonly WorkItemState[],
  seeded: readonly string[],
): Set<string> {
  const keys = competingKeys(states);
  const keysOf = (item: WorkItemState) => keys.get(item.workId) ?? [];
  const repos = new Set(seeded);
  // A holder no longer listed has no repository to chain from, so whatever it
  // holds or held counts as contested.
  const reached = new Set<string>(
    states
      .flatMap((s) => s.heldTargets ?? [])
      .filter((held) => !keys.has(held.holderWorkId))
      .map((held) => exclusiveTargetKey(held.target)),
  );
  let size: number;
  do {
    size = repos.size;
    const inside = items.filter((item) => repos.has(item.repo));
    for (const key of inside.flatMap(keysOf)) reached.add(key);
    for (const item of items) {
      if (keysOf(item).some((key) => reached.has(key))) repos.add(item.repo);
    }
  } while (repos.size > size);
  return repos;
}

/**
 * The one expansion every event goes through. Offers compete within a
 * repository (caps, batches, overlap, serialized areas, dependencies) and
 * across repositories through exclusive targets, and a displaced offer can
 * displace another in turn. So add each seeded repository's whole work, then
 * every repository holding a competitor for a target already reached, until
 * nothing changes. Links, work and coupling count from both sides of the
 * event, since a removed item or released target is only visible before it.
 * This can reach all work of every repository; refreshing more than needed is
 * safe, a stale offer is not.
 */
function expandToCompetitors(
  states: readonly RefreshState[],
  seeds: readonly ChangeSeed[],
): string[] {
  const affected = new Set<string>(seeds.flatMap((seed) => seed.workIds));
  const seeded = seeds.flatMap((seed) => seed.repos);
  if (seeded.length === 0) return [...affected];
  const items = states.flatMap((s) => s.items);
  const repos = states.some(couplesAllRepos)
    ? undefined
    : linkedRepos(states, items, seeded);
  for (const work of [...items, ...states.flatMap(redBaseDuties)]) {
    if (repos === undefined || repos.has(work.repo)) affected.add(work.workId);
  }
  return [...affected];
}

/**
 * The sorted `workId`s, of items and repository duties, to re-evaluate after
 * one source, control or deadline event: a superset of the work whose outcome
 * the event or the passing of time can change. `previous` is the state and
 * instant the last evaluation saw, `state` the one after the event. See the
 * contract at the top of this module for what the Hub must store.
 */
export function affectedWorkIds(
  state: RefreshState,
  event: SourceChangeEvent,
  previous: RefreshState,
): string[] {
  const states = [previous, state];
  const toMs =
    event.kind === "deadline-reached"
      ? Math.max(state.nowMs, event.nowMs)
      : state.nowMs;
  const ids = expandToCompetitors(
    states,
    states.flatMap((s) => [
      seedOf(s, event),
      timeSeed(s, previous.nowMs, toMs),
    ]),
  );
  return ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
