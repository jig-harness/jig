import { claimFromRefusal } from "../../../skills/do-item/scripts/lib/claim.ts";
import { isEpicPickup } from "../../../shared/epic-pickup.ts";
import {
  releasable,
  releasedByAncestry,
} from "../../../skills/do-item/scripts/lib/epic-release.ts";
import { servedParentHold } from "./served-parents.ts";
import { ready, closed } from "./served-pull.ts";
/** Queue facts expanded into the next nodes a served or factory walk visits. */
import type { PoolIssue } from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import { sharedView, type ServedView } from "./served-reads.ts";
import type { Tracker } from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import type { PickupReads } from "../pickup-reads.ts";
import type { ServedOptions, ServedPolicy } from "./served.ts";
import type { pullBlockers } from "./served-pull.ts";
import { openEpic } from "./served-epics.ts";

export const isPickupClaim = (issue: PoolIssue): boolean =>
  !isEpicPickup(issue) && !issue.truncated?.includes("subIssues");

/** A served item in progress, as the claim dispatch monitors. */
export function servedClaim(
  i: PoolIssue,
  identity: string,
  multipleAssignees: boolean,
) {
  const sole =
    i.assignee !== null && (!multipleAssignees || i.assigneeCount === 1);
  return {
    key: i.identifier,
    title: i.title,
    url: i.url,
    state: i.state.name,
    ...(i.nativeType === undefined ? {} : { nativeType: i.nativeType }),
    served: true as const,
    ...(i.assignee === null ? {} : { servedAssignee: i.assignee.name }),
    ...(sole ? { soleServedIdentity: identity } : {}),
    ...(i.updatedAt === undefined ? {} : { updatedAt: i.updatedAt }),
  };
}

export interface PersonRoot {
  issue: PoolIssue;
  acceptanceOnly?: true;
}

/** Additional epic states are visible to acceptance without granting new pickup authority. */
export function personRoots(
  view: ServedView,
  identity: string,
  factory: { identity: string; roots: PoolIssue[] } | undefined,
  progress: PoolIssue[],
): PersonRoot[] {
  const open = view.open().map(({ issue }) => issue);
  const assigned = factory?.identity === identity ? factory.roots : open;
  const roots = new Map<string, PersonRoot>();
  for (const issue of [
    ...assigned,
    ...progress.filter((issue) => issue.hasOpenChildren),
  ])
    roots.set(issue.identifier, { issue });
  for (const issue of view.all?.() ?? [...open, ...progress])
    if (openEpic(issue) && !roots.has(issue.identifier))
      roots.set(issue.identifier, { issue, acceptanceOnly: true });
  return [...roots.values()];
}

/** A queue's already-read relations are reused by the metadata and blocker reads. */
export function carriedRelations(view: ServedView, key: string) {
  return view.held(key)?.relations ?? null;
}

/** A blocker already visited contributes no second node to the next generation. */
export function pulledNodes(
  pull: ReturnType<typeof pullBlockers>,
  seen: ReadonlySet<string>,
  by: string,
) {
  return pull.pulled
    .filter((issue) => !seen.has(issue.identifier))
    .map((issue) => ({
      issue,
      ancestor: pull.origin.rootAncestor,
      ancestors: pull.origin.rootAncestors,
      by,
      epicOrder: undefined,
      planHold: undefined,
      pull: pull.origin,
    }));
}

/** Factory roots carry the bounded reading already made before the walk. */
export function personView(
  tracker: Tracker,
  identity: string,
  options: ServedOptions,
  cache: PickupReads,
): Promise<ServedView> {
  const factory = options.factory;
  if (factory?.identity === identity && factory.view !== undefined)
    return Promise.resolve(factory.view);
  return sharedView(options.views, tracker, identity, options, cache);
}

/**
 * Use the claim's canonical state mapping, including per-type tracker states.
 * A child its epic released (`epic-release.ts`) is not held to `claim_from`;
 * the caller still requires it to be not started and outside `blocked`.
 */
export function servedStartRefusal(
  issue: PoolIssue,
  tracker: Pick<Tracker, "stateName">,
  policy: ServedPolicy,
  released = false,
): string | null {
  if (released && releasable(tracker, issue)) return null;
  return (
    claimFromRefusal(
      tracker,
      issue.identifier,
      issue.state.name,
      policy.claimFrom ?? null,
      issue.nativeType ?? null,
    )?.reason ?? null
  );
}

/** Direct factory roots retain the states the bounded assignment read admitted. */
export function readyForWalk(
  issue: PoolIssue,
  tracker: Pick<Tracker, "stateName">,
  options: ServedOptions,
  released = false,
): boolean {
  const blocked = tracker.stateName("blocked", issue.nativeType ?? null);
  // Factory assignments are admitted by dispatch.states and rechecked by
  // freshPickup. They are not served claims, so claim_from must not hide a
  // direct factory root before its own admission path can inspect it.
  const factoryEligible =
    options.factory?.eligible?.has(issue.identifier) === true;
  if (
    !factoryEligible &&
    servedStartRefusal(issue, tracker, options, released) !== null
  )
    return false;
  if (ready(issue, blocked)) return true;
  if (closed(issue) || isBlocked(issue, blocked)) return false;
  return factoryEligible;
}

function isBlocked(issue: PoolIssue, blocked: string | null): boolean {
  return (
    blocked !== null &&
    issue.state.name.trim().toLowerCase() === blocked.trim().toLowerCase()
  );
}

/** The parent hold of a pulled item, read with no cache of the tick's own. */
export function freshParentHold(
  tracker: Tracker,
  issue: PoolIssue,
  policy: ServedPolicy,
): Promise<string | null> {
  const none = { get: () => null, set: () => undefined };
  return servedParentHold(
    tracker,
    issue,
    none,
    policy.executionPlanBlock,
    undefined,
    policy.mergeEvidence,
    policy.personHold,
  );
}

/** The start-state refusal at launch, unless the item's epics, read live up to `ancestor`, release it. */
export async function freshStartRefusal(
  tracker: Tracker,
  issue: PoolIssue,
  policy: ServedPolicy,
  ancestor: string | undefined,
): Promise<string | null> {
  const refusal = servedStartRefusal(issue, tracker, policy);
  if (refusal === null || ancestor === undefined || !releasable(tracker, issue))
    return refusal;
  const released = await releasedByAncestry(
    tracker,
    issue.identifier,
    ancestor,
    policy.claimFrom ?? null,
  );
  return released ? null : refusal;
}
