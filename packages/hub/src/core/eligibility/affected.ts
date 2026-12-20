// Scope: incremental refresh and monotonic evaluation-generation fencing for
// the pure eligibility evaluator. A source event names where something changed,
// and one expansion rule adds every work item whose offer that change can move.
import { globProblem } from "./glob.ts";
import {
  createOverlapModel,
  evaluateFootprint,
  type OverlapModel,
  patienceKeyOf,
} from "./overlap.ts";
import { defaultExclusiveTargets, exclusiveTargetKey } from "./targets.ts";
import {
  type EligibilityInput,
  type Footprint,
  type OverlapWait,
  type RepoState,
  UNKNOWN_FOOTPRINT,
  type WorkItemState,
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

/**
 * Whether an incoming evaluation `(incomingGeneration, incomingEvidenceRevision)`
 * is allowed to supersede `(currentGeneration, currentEvidenceRevision)`.
 */
export function isEvaluationCurrent(input: {
  readonly currentGeneration: number;
  readonly incomingGeneration: number;
  readonly currentEvidenceRevision: number;
  readonly incomingEvidenceRevision: number;
}): boolean {
  if (input.incomingGeneration < input.currentGeneration) return false;
  if (input.incomingEvidenceRevision < input.currentEvidenceRevision) {
    return false;
  }
  return !(
    input.incomingGeneration === input.currentGeneration &&
    input.incomingEvidenceRevision !== input.currentEvidenceRevision
  );
}

function hasInvalidRepoGlobs(repoState: RepoState | undefined): boolean {
  if (repoState === undefined) return false;
  if ((repoState.serializedUndecidedReason ?? null) !== null) return true;
  for (const globs of Object.values(repoState.areaGlobs ?? {})) {
    if (globs.some((g) => globProblem(g) !== null)) return true;
  }
  return (repoState.overlap?.ignore ?? []).some((g) => globProblem(g) !== null);
}

function modelForRepo(repoState: RepoState | undefined): OverlapModel {
  return createOverlapModel({
    settings: repoState?.overlap,
    fileRates: repoState?.fileRates,
    areaGlobs: repoState?.areaGlobs,
  });
}

function isEvaluatedOverlapDue(
  wait: OverlapWait,
  item: WorkItemState,
  repoState: RepoState | undefined,
  nowMs: number,
): boolean {
  if (hasInvalidRepoGlobs(repoState)) return true;
  const model = modelForRepo(repoState);
  const key = patienceKeyOf(item.priority);
  if (model.settings.expedite.includes(key)) return false;
  if (
    wait.tier3SinceMs !== null &&
    nowMs - wait.tier3SinceMs > model.settings.boundPatienceMs
  ) {
    return true;
  }
  const ev = evaluateFootprint(
    item.footprint ?? UNKNOWN_FOOTPRINT,
    repoState?.inFlight ?? [],
    model,
  );
  if (ev.bound !== null || ev.cost <= 0) return false;
  const patienceEnd = Math.ceil(
    wait.sinceMs + model.settings.patienceMs[key] * ev.cost,
  );
  return nowMs >= patienceEnd;
}

function isOverlapWaitDue(
  wait: OverlapWait | undefined,
  item: WorkItemState,
  repoState: RepoState | undefined,
  nowMs: number,
): boolean {
  if (wait === undefined || item.state !== "ready" || wait.promotedMs !== null)
    return false;
  return isEvaluatedOverlapDue(wait, item, repoState, nowMs);
}

function isStallDue(item: WorkItemState, nowMs: number): boolean {
  if (item.actionKind !== "pickup" || item.stall === undefined) return false;
  if (!item.stall.retryAllowed && item.stall.noticeAlreadySent === true) {
    return false;
  }
  return item.stall.idleSinceMs + item.stall.stalledAfterMs <= nowMs;
}

function isHoldOfferOrLeaseDue(
  item: WorkItemState,
  defaultDrain: number,
  nowMs: number,
): boolean {
  const holdDue =
    item.hold === true &&
    item.holdUntilMs !== undefined &&
    item.holdUntilMs <= nowMs;
  const offerDue =
    item.pendingOffer !== undefined && item.pendingOffer.expiresAtMs <= nowMs;
  const leaseDue =
    item.activeLease !== undefined &&
    item.activeLease.expiresAtMs +
      (item.activeLease.drainMarginMs ?? defaultDrain) <=
      nowMs;
  return holdDue || offerDue || leaseDue;
}

function isItemDeadlineDue(
  item: WorkItemState,
  repoState: RepoState | undefined,
  wait: OverlapWait | undefined,
  defaultDrain: number,
  nowMs: number,
): boolean {
  return (
    isHoldOfferOrLeaseDue(item, defaultDrain, nowMs) ||
    isStallDue(item, nowMs) ||
    isOverlapWaitDue(wait, item, repoState, nowMs)
  );
}

function expiredRepoHoldRepos(
  repos: readonly RepoState[],
  nowMs: number,
): Set<string> {
  const expired = new Set<string>();
  for (const repo of repos) {
    if (
      repo.hold === true &&
      repo.holdUntilMs !== undefined &&
      repo.holdUntilMs <= nowMs
    ) {
      expired.add(repo.repo);
    }
  }
  return expired;
}

function dueItemIds(
  state: Pick<EligibilityInput, "items" | "repos" | "overlapWaits" | "limits">,
  nowMs: number,
): Set<string> {
  const due = new Set<string>();
  const defaultDrain = state.limits?.defaultDrainMarginMs ?? 60_000;
  const repoByName = new Map(state.repos.map((r) => [r.repo, r]));
  const expiredRepos = expiredRepoHoldRepos(state.repos, nowMs);

  for (const item of state.items) {
    if (item.state === "done") continue;
    if (
      expiredRepos.has(item.repo) ||
      isItemDeadlineDue(
        item,
        repoByName.get(item.repo),
        state.overlapWaits?.[item.workId],
        defaultDrain,
        nowMs,
      )
    ) {
      due.add(item.workId);
    }
  }
  return due;
}

type RefreshState = Pick<
  EligibilityInput,
  "items" | "repos" | "overlapWaits" | "limits" | "heldTargets" | "hostRanking"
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

function deadlineSeed(state: RefreshState, nowMs: number): ChangeSeed {
  const due = dueItemIds(state, nowMs);
  return {
    repos: state.items.filter((i) => due.has(i.workId)).map((i) => i.repo),
    workIds: [...due],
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
      return deadlineSeed(state, event.nowMs);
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
  const reached = new Set<string>();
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
  for (const item of items) {
    if (repos === undefined || repos.has(item.repo)) affected.add(item.workId);
  }
  return [...affected];
}

/**
 * The sorted `workId`s to re-evaluate after one source, control or deadline
 * event: a superset of the work whose offer the event can change. `previous` is
 * the state the last evaluation saw, `state` the one after the event.
 */
export function affectedWorkIds(
  state: RefreshState,
  event: SourceChangeEvent,
  previous: RefreshState,
): string[] {
  const states = [previous, state];
  const ids = expandToCompetitors(
    states,
    states.map((s) => seedOf(s, event)),
  );
  return ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
