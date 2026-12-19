// Scope: targeted incremental refresh and monotonic evaluation-generation
// fencing for the pure eligibility evaluator. A single source event refreshes
// only the affected work items instead of sweeping every repository.
import {
  createOverlapModel,
  evaluateFootprint,
  type OverlapModel,
  reachesArea,
  resolveOverlapSettings,
} from "./overlap.ts";
import {
  type EligibilityInput,
  type ExclusiveTargetSpec,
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

function targetIdOf(t: ExclusiveTargetSpec): string {
  return t.kind === "branch"
    ? `branch:${t.sourceInstanceId}:${t.repositoryId}:${t.ref}`
    : `tracker:${t.workspaceId}:${t.itemId}`;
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
  if (!fp.known || !changedFp.known) return serializedAreas.length > 0;
  const ev = evaluateFootprint(fp, probe, model);
  if (ev.cost > 0 || ev.bound !== null) return true;
  return serializedAreas.some(
    (area) =>
      reachesArea(fp, area, model) && reachesArea(changedFp, area, model),
  );
}

function sameRepoAffectedByFootprint(
  items: readonly WorkItemState[],
  repoState: RepoState | undefined,
  repo: string,
  changedFp: Footprint | undefined,
  seedWorkId: string,
): string[] {
  const affected = new Set<string>([seedWorkId]);
  if (changedFp === undefined) return [...affected];
  const model = createOverlapModel({
    settings: repoState?.overlap,
    fileRates: repoState?.fileRates,
    areaGlobs: repoState?.areaGlobs,
  });
  const serializedAreas = repoState?.serializedAreas ?? [];
  const probe: InFlightWork[] = [
    {
      kind: "pull-request",
      ref: seedWorkId,
      workId: seedWorkId,
      footprint: changedFp,
      quiet: false,
    },
  ];
  for (const item of items) {
    if (
      item.repo === repo &&
      footprintImpactsItem(item, changedFp, probe, serializedAreas, model)
    ) {
      affected.add(item.workId);
    }
  }
  return [...affected];
}

function isWaitDue(
  wait: OverlapWait | undefined,
  item: WorkItemState,
  repoState: RepoState | undefined,
  nowMs: number,
): boolean {
  if (wait === undefined) return false;
  const boundPatience = resolveOverlapSettings(
    repoState?.overlap,
  ).boundPatienceMs;
  if (
    wait.tier3SinceMs !== null &&
    wait.promotedMs === null &&
    nowMs - wait.tier3SinceMs > boundPatience
  ) {
    return true;
  }
  return wait.sinceMs <= nowMs && item.state === "ready";
}

function isItemDeadlineDue(
  item: WorkItemState,
  repoState: RepoState | undefined,
  wait: OverlapWait | undefined,
  defaultDrain: number,
  nowMs: number,
): boolean {
  if (item.holdUntilMs !== undefined && item.holdUntilMs <= nowMs) return true;
  if (
    item.pendingOffer !== undefined &&
    item.pendingOffer.expiresAtMs <= nowMs
  ) {
    return true;
  }
  if (item.activeLease !== undefined) {
    const drain = item.activeLease.drainMarginMs ?? defaultDrain;
    if (item.activeLease.expiresAtMs + drain <= nowMs) return true;
  }
  if (
    item.stall !== undefined &&
    item.stall.idleSinceMs + item.stall.stalledAfterMs <= nowMs
  ) {
    return true;
  }
  return isWaitDue(wait, item, repoState, nowMs);
}

function deadlineDueWorkIds(
  state: Pick<EligibilityInput, "items" | "repos" | "overlapWaits" | "limits">,
  nowMs: number,
): string[] {
  const affected = new Set<string>();
  const defaultDrain = state.limits?.defaultDrainMarginMs ?? 60_000;
  const repoByName = new Map(state.repos.map((r) => [r.repo, r]));

  for (const repo of state.repos) {
    if (repo.holdUntilMs !== undefined && repo.holdUntilMs <= nowMs) {
      for (const id of repoWorkIds(state.items, repo.repo)) affected.add(id);
    }
  }
  for (const item of state.items) {
    if (
      isItemDeadlineDue(
        item,
        repoByName.get(item.repo),
        state.overlapWaits?.[item.workId],
        defaultDrain,
        nowMs,
      )
    ) {
      affected.add(item.workId);
    }
  }
  return [...affected];
}

function trackerChangedWorkIds(
  items: readonly WorkItemState[],
  event: Extract<SourceChangeEvent, { kind: "tracker-changed" }>,
): string[] {
  const affected = new Set<string>([event.workId]);
  const changedItem = items.find((i) => i.workId === event.workId);
  const changedAreas = new Set(changedItem?.areas ?? []);
  for (const item of items) {
    if (item.repo !== event.repo) continue;
    const isDependent = (item.blockedBy ?? []).some(
      (dep) => dep === event.itemId || dep === event.workId,
    );
    const sharesArea =
      changedAreas.size > 0 &&
      item.actionKind === "pickup" &&
      (item.areas ?? []).some((area) => changedAreas.has(area));
    if (isDependent || sharesArea) affected.add(item.workId);
  }
  return [...affected];
}

function leaseChangedWorkIds(
  items: readonly WorkItemState[],
  repoState: RepoState | undefined,
  event: Extract<SourceChangeEvent, { kind: "lease-changed" }>,
): string[] {
  const released = items.find((i) => i.workId === event.workId);
  const affected = new Set<string>(
    sameRepoAffectedByFootprint(
      items,
      repoState,
      event.repo,
      released?.footprint,
      event.workId,
    ),
  );
  const releasedTargets = new Set(
    (released?.exclusiveTargets ?? []).map(targetIdOf),
  );
  if (releasedTargets.size === 0) return [...affected];
  for (const item of items) {
    if (
      item.repo === event.repo &&
      (item.exclusiveTargets ?? []).some((t) =>
        releasedTargets.has(targetIdOf(t)),
      )
    ) {
      affected.add(item.workId);
    }
  }
  return [...affected];
}

function controlChangedWorkIds(
  items: readonly WorkItemState[],
  event: Extract<SourceChangeEvent, { kind: "control-changed" }>,
): string[] {
  if (event.targetId === undefined) return repoWorkIds(items, event.repo);
  return items
    .filter(
      (item) =>
        item.repo === event.repo &&
        (item.workId === event.targetId || item.itemId === event.targetId),
    )
    .map((item) => item.workId);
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
      ids = controlChangedWorkIds(state.items, event);
      break;
    case "grant-changed":
    case "fence-changed":
      ids = repoWorkIds(state.items, event.repo);
      break;
    case "lease-changed":
      ids = leaseChangedWorkIds(state.items, repoByName.get(event.repo), event);
      break;
    case "deadline-reached":
      ids = deadlineDueWorkIds(state, event.nowMs);
      break;
  }
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
