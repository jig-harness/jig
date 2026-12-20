// Scope: targeted incremental refresh and monotonic evaluation-generation
// fencing for the pure eligibility evaluator. A single source event refreshes
// only the affected work items instead of sweeping every repository.
import { globProblem } from "./glob.ts";
import {
  canonicalFootprint,
  createOverlapModel,
  evaluateFootprint,
  isOpenEndedFootprint,
  type OverlapModel,
  patienceKeyOf,
  reachesArea,
  sharedUnits,
} from "./overlap.ts";
import { defaultExclusiveTargets, exclusiveTargetKey } from "./targets.ts";
import {
  type EligibilityInput,
  type Footprint,
  type InFlightWork,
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

function repoWorkIds(items: readonly WorkItemState[], repo: string): string[] {
  return items.filter((item) => item.repo === repo).map((item) => item.workId);
}

function hasInvalidRepoGlobs(repoState: RepoState | undefined): boolean {
  if (repoState === undefined) return false;
  if ((repoState.serializedUndecidedReason ?? null) !== null) return true;
  for (const globs of Object.values(repoState.areaGlobs ?? {})) {
    if (globs.some((g) => globProblem(g) !== null)) return true;
  }
  return (repoState.overlap?.ignore ?? []).some((g) => globProblem(g) !== null);
}

function openRepoPickupIds(
  items: readonly WorkItemState[],
  repo: string,
): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (
      item.repo === repo &&
      item.actionKind === "pickup" &&
      item.state !== "done"
    ) {
      out.push(item.workId);
    }
  }
  return out;
}

function reachesSharedSerializedArea(
  fp: Footprint,
  changedFp: Footprint,
  serializedAreas: readonly string[],
  model: OverlapModel,
): boolean {
  return serializedAreas.some(
    (area) =>
      reachesArea(fp, area, model) && reachesArea(changedFp, area, model),
  );
}

function footprintImpactsItem(
  item: WorkItemState,
  changedFp: Footprint,
  probe: readonly InFlightWork[],
  serializedAreas: readonly string[],
  model: OverlapModel,
): boolean {
  if (item.actionKind !== "pickup" || item.state === "done") return false;
  const fp = item.footprint ?? UNKNOWN_FOOTPRINT;
  if (
    serializedAreas.length > 0 &&
    (isOpenEndedFootprint(fp) || isOpenEndedFootprint(changedFp))
  ) {
    return true;
  }
  // An unreadable changed footprint may share files with any open pickup, so
  // refresh conservatively instead of leaving its overlap evaluation stale.
  if (!changedFp.known) return true;
  if (!fp.known) return false;
  if (
    sharedUnits(
      canonicalFootprint(fp, model),
      canonicalFootprint(changedFp, model),
      model,
    ).length > 0
  ) {
    return true;
  }
  const ev = evaluateFootprint(fp, probe, model);
  return (
    ev.shares.length > 0 ||
    ev.bound !== null ||
    reachesSharedSerializedArea(fp, changedFp, serializedAreas, model)
  );
}

function modelForRepo(repoState: RepoState | undefined): OverlapModel {
  return createOverlapModel({
    settings: repoState?.overlap,
    fileRates: repoState?.fileRates,
    areaGlobs: repoState?.areaGlobs,
  });
}

function sameRepoAffectedByFootprint(
  items: readonly WorkItemState[],
  repoState: RepoState | undefined,
  repo: string,
  changedFp: Footprint | undefined,
  seedWorkId: string,
): string[] {
  const affected = new Set<string>([seedWorkId]);
  if (hasInvalidRepoGlobs(repoState)) {
    for (const id of openRepoPickupIds(items, repo)) affected.add(id);
    return [...affected];
  }
  const serializedAreas = repoState?.serializedAreas ?? [];
  const effectiveFp = changedFp ?? UNKNOWN_FOOTPRINT;
  const model = modelForRepo(repoState);
  const probe: InFlightWork[] = [
    {
      kind: "pull-request",
      ref: seedWorkId,
      workId: seedWorkId,
      footprint: effectiveFp,
      quiet: false,
    },
  ];
  for (const item of items) {
    if (
      item.repo === repo &&
      footprintImpactsItem(item, effectiveFp, probe, serializedAreas, model)
    ) {
      affected.add(item.workId);
    }
  }
  return [...affected];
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

function deadlineDueWorkIds(
  state: Pick<EligibilityInput, "items" | "repos" | "overlapWaits" | "limits">,
  nowMs: number,
): string[] {
  const repoByName = new Map(state.repos.map((r) => [r.repo, r]));
  const due = dueItemIds(state, nowMs);
  // An expiring offer or lease can free its footprint or exclusive targets, so
  // refresh every waiter affected by the same footprint or target as well.
  const affected = new Set<string>(due);
  for (const workId of due) {
    const item = state.items.find((i) => i.workId === workId);
    if (item === undefined) continue;
    addReleasedFootprintAndTargets(
      state.items,
      repoByName.get(item.repo),
      item.repo,
      workId,
      item.footprint,
      affected,
    );
  }
  return [...affected];
}

function itemMatchesTrackerChange(
  item: WorkItemState,
  event: Extract<SourceChangeEvent, { kind: "tracker-changed" }>,
  changedAreas: ReadonlySet<string>,
): boolean {
  if (item.repo !== event.repo) return false;
  const isDependent = (item.blockedBy ?? []).some(
    (dep) => dep === event.itemId || dep === event.workId,
  );
  if (isDependent) return true;
  return (
    changedAreas.size > 0 &&
    item.actionKind === "pickup" &&
    (item.areas ?? []).some((area) => changedAreas.has(area))
  );
}

function trackerChangedWorkIds(
  items: readonly WorkItemState[],
  event: Extract<SourceChangeEvent, { kind: "tracker-changed" }>,
): string[] {
  const affected = new Set<string>([event.workId]);
  const changedItem = items.find((i) => i.workId === event.workId);
  const changedAreas = new Set(changedItem?.areas ?? []);
  for (const item of items) {
    if (itemMatchesTrackerChange(item, event, changedAreas)) {
      affected.add(item.workId);
    }
  }
  return [...affected];
}

function addReleasedFootprintAndTargets(
  items: readonly WorkItemState[],
  repoState: RepoState | undefined,
  repo: string,
  workId: string,
  footprint: Footprint | undefined,
  affected: Set<string>,
): void {
  for (const id of sameRepoAffectedByFootprint(
    items,
    repoState,
    repo,
    footprint,
    workId,
  )) {
    affected.add(id);
  }
  const released = items.find((i) => i.workId === workId);
  if (released === undefined) return;
  const releasedTargets = new Set(
    defaultExclusiveTargets(released).map(exclusiveTargetKey),
  );
  if (releasedTargets.size === 0) return;
  // Check across all repos because tracker-assignment exclusivity can span repositories.
  for (const item of items) {
    if (
      defaultExclusiveTargets(item).some((t) =>
        releasedTargets.has(exclusiveTargetKey(t)),
      )
    ) {
      affected.add(item.workId);
    }
  }
}

function leaseChangedWorkIds(
  items: readonly WorkItemState[],
  repoState: RepoState | undefined,
  event: Extract<SourceChangeEvent, { kind: "lease-changed" }>,
): string[] {
  const released = items.find((i) => i.workId === event.workId);
  const affected = new Set<string>();
  addReleasedFootprintAndTargets(
    items,
    repoState,
    event.repo,
    event.workId,
    released?.footprint,
    affected,
  );
  return [...affected];
}

function controlChangedWorkIds(
  state: Pick<EligibilityInput, "items" | "repos" | "limits">,
  event: Extract<SourceChangeEvent, { kind: "control-changed" }>,
): string[] {
  const items = state.items;
  if (event.targetId === undefined) return repoWorkIds(items, event.repo);
  const hit = items.filter(
    (item) =>
      item.repo === event.repo &&
      (item.workId === event.targetId ||
        item.itemId === event.targetId ||
        item.stableId === event.targetId),
  );
  if (hit.length === 0) return [];
  if (hit.every((item) => item.actionKind !== "pickup")) {
    return hit.map((item) => item.workId);
  }
  // A stop can withdraw a pickup's pending offer. Its batch members, the
  // repository's capacity competitors, and the work waiting on its exclusive
  // targets or footprint can all change, and a global cap reaches every repository.
  if (state.limits?.maxOffers !== undefined) {
    return items.map((item) => item.workId);
  }
  const repoState = state.repos.find((r) => r.repo === event.repo);
  const affected = new Set<string>(repoWorkIds(items, event.repo));
  for (const item of hit) {
    addReleasedFootprintAndTargets(
      items,
      repoState,
      item.repo,
      item.workId,
      item.footprint,
      affected,
    );
  }
  return [...affected];
}

/**
 * Determine the exact sorted set of `workId`s affected by a single source,
 * control or deadline event. Unrelated repositories and unaffected siblings
 * are never included.
 */
export function affectedWorkIds(
  state: Pick<EligibilityInput, "items" | "repos" | "overlapWaits" | "limits">,
  event: SourceChangeEvent,
): string[] {
  const repoByName = new Map(state.repos.map((r) => [r.repo, r]));
  let ids: string[];
  switch (event.kind) {
    case "tracker-changed":
      ids = trackerChangedWorkIds(state.items, event);
      break;
    case "pr-changed":
      ids = sameRepoAffectedByFootprint(
        state.items,
        repoByName.get(event.repo),
        event.repo,
        event.footprint,
        event.workId,
      );
      break;
    case "ci-changed":
      ids = event.defaultBranch
        ? repoWorkIds(state.items, event.repo)
        : event.workId !== undefined
          ? [event.workId]
          : [];
      break;
    case "control-changed":
      ids = controlChangedWorkIds(state, event);
      break;
    case "grant-changed":
    case "fence-changed":
      ids = repoWorkIds(state.items, event.repo);
      break;
    case "lease-changed":
      ids = leaseChangedWorkIds(state.items, repoByName.get(event.repo), event);
      break;
    case "host-changed":
      ids = state.items.map((item) => item.workId);
      break;
    case "policy-changed":
      ids =
        event.repo !== undefined
          ? repoWorkIds(state.items, event.repo)
          : state.items.map((item) => item.workId);
      break;
    case "deadline-reached":
      ids = deadlineDueWorkIds(state, event.nowMs);
      break;
  }
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
