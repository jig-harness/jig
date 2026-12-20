/**
 * Served assignments, inherited through epics, with metadata kept at
 * updatedAt. The tracker is read through the tick's view of the person's
 * queue (`served-reads.ts`): one queue read, batched lookups, and the
 * previous reading reused when the change probe finds nothing changed. A
 * read the tracker's rate limit refuses stops the walk, which reports the
 * limit once rather than one unplaced row per item.
 */
import {
  EPIC_PICKUP_REASON,
  isEpicPickup,
} from "../../../shared/epic-pickup.ts";
import type { PlanMergeReader } from "./plan-merges.ts";
import { finishAdmission, type Candidate } from "./served-admission.ts";
import { cacheForTracker } from "./tracker-cache.ts";
import {
  personRoots,
  personView,
  readyForWalk,
  carriedRelations,
  pulledNodes,
  type PersonRoot,
  isPickupClaim,
  servedClaim,
  servedStartRefusal,
  freshParentHold,
  freshStartRefusal,
} from "./served-walk-inputs.ts";
import type {
  Assigner,
  CanonicalState,
  PoolIssue,
  Tracker,
} from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import { assigner, nodeMetadata, type Metadata } from "./served-metadata.ts";
import { chainOf } from "./served-chain.ts";
import { isUnavailable } from "../../../skills/do-item/scripts/lib/tracker/unavailable.ts";
import { noCredentialFailure, scopeFailureRow } from "./scope-failures.ts";
import {
  claimsUnread,
  claimsUnreadRow,
  itemFailed,
  limitedRow,
  noteFailure,
  readFailureRow,
} from "./served-failures.ts";
import {
  isRateLimited,
  type TrackerRateLimited,
} from "../../../shared/outbound/budget.ts";
import {
  parentHoldUnread,
  servedParentHold,
  servedParentSteps,
} from "./served-parents.ts";
import {
  openBlockers,
  pullBlockers,
  ready,
  type OpenBlocker,
  type PullOrigin,
} from "./served-pull.ts";
import {
  childPlanHold,
  notePlanNeed,
  type PlanNeeds,
} from "./epic-plan-needs.ts";
import {
  type PassOver,
  type FinishedEpic,
  type UnreadEpics,
  parkedOnPerson,
  type EpicWalk,
  epicBelongsHere,
  openEpic,
  readChildren,
  tailOnly,
} from "./served-epics.ts";
import {
  NEEDS_REPOSITORY_LABEL,
  otherRepoLabel,
  type RepoScope,
  type UnlabeledMode,
  unlabeledOutcome,
} from "./served-repo.ts";
import { freshAuthority, freshPulledAuthority } from "./served-authority.ts";
import {
  childMergeEvidence,
  readChildStates,
  servedPlan,
} from "./served-plan.ts";
import type { ServedView, ServedViews } from "./served-reads.ts";
import { releasedBelow } from "../../../skills/do-item/scripts/lib/epic-release.ts";
import type { ServedPerson } from "../serve-config.ts";
import { pickupReads, type PickupReads } from "../pickup-reads.ts";
import { PERSON_HOLD, queueHold, type QueueHoldPolicy } from "../queue-rank.ts";
import { seenOrHeld } from "../queue-rank.ts";
import { failureText } from "../text.ts";
import type { ClaimedItem, Unplaced, WantedItem } from "../types.ts";
import { isoFromMs } from "../../../shared/time.ts";
import type { ReconcileVocabulary } from "../../../skills/do-item/scripts/reconcile_parent_status.ts";

export type { FinishedEpic } from "./served-epics.ts";

export interface ServedReading {
  wanted: WantedItem[];
  unplaced: Unplaced[];
  claimed: ClaimedItem[];
  finishedEpics: FinishedEpic[];
  unreadEpics: UnreadEpics;
  /** The tracker refused the reads for its rate limit: until when, in ISO 8601. */
  limitedUntil?: string;
  /** A served identity's queue, or an item in it, failed to read for another reason: the wanted items are not all known. */
  incomplete?: boolean;
  /** A served identity's queue itself was not read (it failed, or the rate limit stopped it): its claims are not known. */
  claimsUnknown?: true;
  /** What each read that fails the record raised: a queue's, or an item's a failed call stopped, so every class reaches the record. */
  failures?: unknown[];
}
export interface ServedPolicy extends QueueHoldPolicy {
  /** The default branch's allowed claim states, when configured. */
  claimFrom?: readonly CanonicalState[] | null;
  mergeEvidence?: PlanMergeReader | undefined;
  executionPlanBlock?: string;
  /** This repository's label and the other repositories': an item carrying another's is not this checkout's to start. */
  repoScope?: RepoScope;
  /** What this checkout does with an item no repository label places; `start` when absent. */
  unlabeled?: UnlabeledMode;
  /** Identity of the tracker whose unplaced items this reading reports. */
  trackerNamespace?: string;
  /** The same tracker labels and workflows the acceptance pass reads. */
  vocabulary?: ReconcileVocabulary | undefined;
}
export interface ServedOptions extends ServedPolicy {
  /** Factory roots already authorized by its bounded assignment read. */
  factory?: {
    identity: string;
    roots: PoolIssue[];
    view?: ServedView | undefined;
    eligible?: ReadonlySet<string>;
  };
  cache?: PickupReads;
  nowMs: number;
  headroom: boolean;
  bound?: import("./tracker-facets.ts").FacetBound;
  /** The tick's views, shared by every repository that reads the same tracker, team and person. */
  views?: ServedViews;
  /** Why a local pickup record keeps an item from starting. */
  passOver?: PassOver;
}
/** An unplaced row's target, with the title and link the listing returned for it. */
const itemOf = (i: PoolIssue) => ({
  target: i.identifier,
  title: i.title,
  url: i.url,
});

/** What the walks of every served identity in one reading share about epics. */
interface EpicState {
  walks: EpicWalk[];
  planNeeds: PlanNeeds;
  finishedEpics: FinishedEpic[];
  unreadEpics: UnreadEpics;
  /** Items whose failed read is already recorded, so a later visit does not report it again. */
  reported: Set<string>;
}

/** What one served identity's queue gave: its claims, its holds and candidates, and the limit that stopped it. */
interface PersonReading {
  claimed: ClaimedItem[];
  unplaced: Unplaced[];
  candidates: Candidate[];
  limited: { error: TrackerRateLimited; view: ServedView | null } | null;
  /** What failed each read that fails the record: the scope's cause or the error thrown. */
  failures: unknown[];
  /** An item's read failed, so the items below it are unknown. */
  partial: boolean;
  /** Why the queue's items in progress were not read, so its claims are unknown; `null` when they were. */
  claimsUnread: string | null;
  /** What failed the read of its claims, when a call did. */
  claimsCause?: unknown;
}

/** Read one served identity's queue and walk it; an unreadable one is one unplaced row. */
async function readPerson(
  tracker: Tracker,
  identity: string,
  options: ServedOptions,
  cache: PickupReads,
  seen: Set<string>,
  shared: EpicState,
): Promise<PersonReading> {
  const got: PersonReading = {
    claimed: [],
    unplaced: [],
    candidates: [],
    limited: null,
    failures: [],
    partial: false,
    claimsUnread: null,
  };
  let view: ServedView | null = null;
  try {
    view = await personView(tracker, identity, options, cache);
    if (view.limited !== null) got.limited = { error: view.limited, view };
    if (view.limited !== null || view.unavailable !== undefined)
      shared.unreadEpics.all = true;
    if (view.unavailable !== undefined) {
      got.failures.push(view.unavailableCause ?? view.unavailable);
      got.unplaced.push(
        scopeFailureRow(
          tracker,
          view,
          `the served assignments could not be read: ${view.unavailable}`,
          view.unavailableCause,
        ),
      );
    }
    got.claimsUnread = claimsUnread(view);
    if (view.unavailable !== undefined) got.claimsCause = view.unavailableCause;
    const progress = view.progress();
    got.claimed = progress
      .filter(isPickupClaim)
      .map((item) => servedClaim(item, identity, tracker.adapter === "github"));
    // Claims are monitored either way; an invalid scope only starts nothing.
    if (options.repoScope?.invalid !== undefined) return got;
    // The walk fills `got` as it goes, so a limit met in a later generation
    // keeps what the earlier ones placed.
    await walk(
      { tracker, identity, options, cache, view, seen, ...shared },
      personRoots(view, identity, options.factory, progress),
      got,
    );
  } catch (error) {
    shared.unreadEpics.all = true;
    if (view === null) {
      got.claimsUnread = claimsUnread(null, error);
      got.claimsCause = error;
    }
    if (isRateLimited(error)) got.limited ??= { error, view };
    else {
      got.failures.push(error);
      got.unplaced.push(readFailureRow(tracker, identity, view, error));
    }
  } finally {
    view?.save();
  }
  return got;
}

/** Read every served identity for this adapter; an unreadable identity starts nothing. */
export async function readServedPickups(
  tracker: Tracker,
  people: readonly ServedPerson[],
  options: ServedOptions,
): Promise<ServedReading> {
  options =
    options.views === undefined ? { ...options, views: new Map() } : options;
  if (
    options.factory !== undefined &&
    people.some(
      (p) =>
        p.tracker[tracker.adapter as keyof ServedPerson["tracker"]] ===
        options.factory?.identity,
    )
  ) {
    const { factory: _factory, ...withoutFactory } = options;
    options = withoutFactory;
  }
  const cache = cacheForTracker(tracker, options.cache ?? pickupReads);
  const out: ServedReading = {
    wanted: [],
    unplaced: [],
    claimed: [],
    finishedEpics: [],
    unreadEpics: { all: false, keys: new Set() },
  };
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const shared: EpicState = {
    walks: [],
    planNeeds: new Map(),
    finishedEpics: out.finishedEpics,
    unreadEpics: out.unreadEpics,
    reported: new Set(),
  };
  let limited: PersonReading["limited"] = null;
  if (options.repoScope?.invalid !== undefined)
    out.unplaced.push({
      target: tracker.adapter,
      record: "tracker",
      reason: `served pickups are refused: the repository scope is invalid: ${options.repoScope.invalid}`,
    });
  const identities = [...people];
  if (
    options.factory !== undefined &&
    !identities.some(
      (p) =>
        p.tracker[tracker.adapter as keyof ServedPerson["tracker"]] ===
        options.factory?.identity,
    )
  )
    identities.push({
      name: options.factory.identity,
      forge: [],
      tracker: { [tracker.adapter]: options.factory.identity },
    });
  for (const person of identities) {
    const identity =
      person.tracker[tracker.adapter as keyof ServedPerson["tracker"]];
    if (identity === undefined) continue;
    const got = await readPerson(
      tracker,
      identity,
      options,
      cache,
      seen,
      shared,
    );
    out.claimed.push(...got.claimed);
    out.unplaced.push(...got.unplaced);
    if (got.claimsUnread !== null) {
      out.claimsUnknown = true;
      out.unplaced.push(
        claimsUnreadRow(
          identity,
          got.claimsUnread,
          noCredentialFailure(got.claimsCause),
        ),
      );
    }
    candidates.push(...got.candidates);
    noteFailure(out, got);
    limited ??= got.limited;
  }
  if (limited !== null) {
    out.unplaced.push(limitedRow(tracker, limited.error, limited.view));
    out.limitedUntil = isoFromMs(limited.error.resetAt);
  }
  finishAdmission(candidates, shared, out, options);
  out.finishedEpics.sort((a, b) =>
    a.issue.identifier.localeCompare(b.issue.identifier),
  );
  return out;
}

/** Launch-time revalidation; do-item's serialized claim repeats the ancestry and writer checks at the write. */
export async function freshServedPickup(
  tracker: Tracker,
  key: string,
  identity: string,
  ancestor?: string,
  policy: ServedPolicy = {},
  blockingFor?: string,
): Promise<PoolIssue | string> {
  try {
    const issue = await tracker.poolIssue(key);
    if (
      issue === null ||
      !ready(issue, tracker.stateName("blocked", issue.nativeType ?? null))
    )
      return "the served item is no longer open and not started";
    const refusal = await freshStartRefusal(
      tracker,
      issue,
      policy,
      blockingFor === undefined ? ancestor : undefined,
    );
    if (refusal !== null) return refusal;
    if (isEpicPickup(issue)) return EPIC_PICKUP_REASON;
    if (policy.repoScope?.invalid !== undefined)
      return `the repository scope is invalid: ${policy.repoScope.invalid}`;
    const elsewhere = otherRepoLabel(issue.labels, policy.repoScope);
    if (elsewhere !== null)
      return `it carries the repository label ${elsewhere}, which is another repository's`;
    const unlabeled = unlabeledOutcome(
      issue.labels,
      policy.repoScope,
      policy.unlabeled,
    );
    if (unlabeled === "hold") return NEEDS_REPOSITORY_LABEL;
    if (unlabeled === "leave")
      return "no repository label places it, and this repository is not its team's default";
    const parentHold = await freshParentHold(tracker, issue, policy);
    if (parentHold !== null) return parentHold;
    const held = queueHold(
      {
        issue,
        blockers: (
          await openBlockers(
            (k) => tracker.poolIssue(k),
            await tracker.listRelations(key),
          )
        ).map((b) => b.key),
        unblocks: 0,
      },
      policy,
    );
    if (held !== null) return held;
    const authority =
      blockingFor === undefined
        ? await freshAuthority(tracker, issue, identity, ancestor)
        : await freshPulledAuthority(
            tracker,
            issue,
            identity,
            blockingFor,
            ancestor,
            policy,
            (item) => freshParentHold(tracker, item, policy),
          );
    if (authority !== null) return authority;
    return issue;
  } catch (error) {
    return `the served assignment cannot be read again: ${failureText(error)}`;
  }
}

interface Pending extends PersonRoot {
  ancestor: string | undefined;
  /** Every epic the walk passed through to reach the item, outermost to nearest. */
  ancestors?: string[] | undefined;
  by: string | undefined;
  epicOrder: number | undefined;
  planHold: string | undefined;
  /** Notes the epic's need once this node is placed held by `planHold`, never while it is only queued for the walk. */
  planNote?: (() => void) | undefined;
  /** Set for a blocker pulled forward: the item whose authority it is worked on. */
  pull?: PullOrigin | undefined;
  /** The epic above released the item (`epic-release.ts`): `claim_from` does not hold it while it has not started. */
  released?: boolean | undefined;
}
interface WalkContext extends EpicState {
  tracker: Tracker;
  identity: string;
  options: ServedOptions;
  cache: PickupReads;
  view: ServedView;
  seen: Set<string>;
}
/** What one node of the walk found, merged in the walk's order. */
interface Found {
  unplaced: Unplaced[];
  candidates: Candidate[];
  pending: Pending[];
  /** What failed each read of this node that fails the record. */
  failures: unknown[];
  /** A read of this node failed: the claims below it are unknown. */
  partial: boolean;
}

/**
 * Visit the roots, then each generation of children at once so their reads
 * leave together, merging each node's finds in order into `all`. A
 * rate-limited read ends the walk with the earlier generations' finds in `all`.
 */
async function walk(
  ctx: WalkContext,
  roots: PersonRoot[],
  all: Omit<Found, "pending">,
): Promise<Omit<Found, "pending">> {
  let generation: Pending[] = roots.map((root) => ({
    ...root,
    ancestor: undefined,
    by: undefined,
    epicOrder: undefined,
    planHold: undefined,
  }));
  while (generation.length > 0) {
    // Each visit fills a record the walk owns, so what a visit found before
    // it rejected is merged all the same.
    const nodes = generation.map((node) => ({ node, found: newFound() }));
    const visits = nodes.map(({ node, found }) => visitNode(ctx, node, found));
    const settled = await Promise.allSettled(visits);
    generation = [];
    settled.forEach((s, i) => {
      const visited = nodes[i];
      if (visited === undefined) return;
      const { node, found } = visited;
      if (found.partial)
        for (const key of [node.issue.identifier, ...(node.ancestors ?? [])])
          ctx.unreadEpics.keys.add(key);
      all.unplaced.push(...found.unplaced);
      all.candidates.push(...found.candidates);
      all.failures.push(...found.failures);
      all.partial ||= found.partial;
      if (s.status === "fulfilled") generation.push(...found.pending);
    });
    try {
      await Promise.all(visits);
    } catch (error) {
      // The walk ends with this one error; every other rejected visit is a
      // failed read kept here, and a rate limit is the walk's limit alone.
      for (const s of settled)
        if (
          s.status === "rejected" &&
          s.reason !== error &&
          !isRateLimited(s.reason)
        )
          all.failures.push(s.reason);
      throw error;
    }
  }
  return all;
}

function noteFinished(
  ctx: WalkContext,
  { issue, ancestor }: Pending,
  tailOnly: boolean,
  by: () => Promise<Assigner | null>,
): boolean {
  if (ctx.view.limited !== null || ctx.view.unavailable !== undefined) {
    ctx.unreadEpics.keys.add(issue.identifier);
    return false;
  }
  ctx.finishedEpics.push({
    issue,
    view: ctx.view,
    tailOnly,
    writerAssigned: async () =>
      ancestor !== undefined || (await by())?.trusted === true,
  });
  return true;
}

async function enqueueChildren(
  ctx: WalkContext,
  node: Pending,
  meta: Metadata,
  found: Found,
  candidate?: Candidate,
): Promise<boolean> {
  const { options } = ctx;
  const { issue } = node;
  if (candidate === undefined && !epicBelongsHere(issue, options)) return false;
  const { children, unread } = await readChildren(
    ctx.view,
    meta.children,
    found,
  );
  if (candidate === undefined && !tailOnly(issue, children, unread, options))
    return false;
  const planned = servedPlan(
    meta.description ?? "",
    issue.identifier,
    {},
    options.executionPlanBlock,
  ).present;
  const live = await readChildStates(ctx, children, meta.description ?? "", {
    unread,
    planned,
    note: (child, error) => {
      // Another branch may visit this issue later. Keep its failure once.
      if (ctx.reported.has(child.identifier)) return;
      ctx.reported.add(child.identifier);
      unreadable(child, failureText(error), found, [error]);
    },
    fail: (error) => itemFailed(found, error),
  });
  const recordTailOnly = () =>
    !found.partial &&
    tailOnly(issue, children, unread, options) &&
    noteFinished(ctx, node, true, async () => meta.by);
  if (candidate === undefined) return recordTailOnly();
  const selection = servedPlan(
    meta.description ?? "",
    issue.identifier,
    live,
    options.executionPlanBlock,
    await childMergeEvidence(ctx.tracker, meta.description, options),
  );
  const parked = selection.present
    ? []
    : children.filter((c) => parkedOnPerson(c, ctx.tracker, options));
  const finished = recordTailOnly();
  if (!finished)
    ctx.walks.push({
      key: issue.identifier,
      children: children.map((c) => c.identifier),
      unread,
      working: children.some(
        (child) => child.state.type === "started" && !parked.includes(child),
      ),
      parked: parked.map((c) => c.identifier),
    });
  found.pending.push(
    ...childNodes(ctx, node, children, selection, candidate.by),
  );
  return finished;
}

/** The walk's next nodes under an epic: its children, with the epic's ancestry, plan and release. */
function childNodes(
  ctx: WalkContext,
  node: Pending,
  children: PoolIssue[],
  selection: ReturnType<typeof servedPlan>,
  by: string,
): Pending[] {
  const { issue, ancestor } = node;
  const released = releasedBelow(
    ctx.tracker,
    issue,
    node.released === true,
    ctx.options.claimFrom ?? null,
  );
  return children.map((child) => ({
    issue: child,
    ancestor: ancestor ?? issue.identifier,
    ancestors: [...(node.ancestors ?? []), issue.identifier],
    by,
    epicOrder: selection.present
      ? selection.order.indexOf(child.identifier)
      : undefined,
    planHold: childPlanHold(selection, child, issue),
    planNote: () => notePlanNeed(ctx.planNeeds, issue, selection, child),
    released,
  }));
}

/**
 * Whether the walk passes this node by: seen, nothing to start and no epic to
 * walk, another repository's item, or one no label places that the default
 * repository starts (an epic is still walked; its children carry labels).
 */
function leavesNode(
  node: Pending,
  options: ServedOptions,
  seen: ReadonlySet<string>,
  tracker: Pick<Tracker, "stateName">,
): boolean {
  const { issue } = node;
  const walkedEpic =
    openEpic(issue) &&
    (issue.hasOpenChildren ||
      issue.hasChildren === true ||
      issue.truncated.length > 0);
  if (
    seenOrHeld(issue, options, seen) ||
    (!readyForWalk(issue, tracker, options, node.released) && !walkedEpic)
  )
    return true;
  return (
    !walkedEpic &&
    (otherRepoLabel(issue.labels, options.repoScope) !== null ||
      unlabeledOutcome(issue.labels, options.repoScope, options.unlabeled) ===
        "leave")
  );
}

function newFound(): Found {
  return {
    unplaced: [],
    candidates: [],
    pending: [],
    failures: [],
    partial: false,
  };
}

async function visitNode(
  ctx: WalkContext,
  node: Pending,
  found: Found,
): Promise<Found> {
  const { tracker, options, seen } = ctx;
  const { issue, ancestor } = node;
  if (leavesNode(node, options, seen, tracker)) return found;
  // A child assigned elsewhere is not inherited. A direct assignment is read in its owner's list.
  if (ancestor !== undefined && issue.assignee !== null) return found;
  seen.add(issue.identifier);
  if (issue.truncated.length) {
    itemFailed(found);
    found.unplaced.push({
      ...itemOf(issue),
      record: "tracker",
      reason: issue.truncated.includes("subIssues")
        ? "the item's sub-issues cannot be read completely"
        : "the item cannot be read completely",
    });
    return found;
  }
  try {
    await placeNode(ctx, node, found);
  } catch (error) {
    if (isRateLimited(error)) throw error;
    if (ctx.view.scope !== undefined && isUnavailable(error)) throw error;
    if (!ctx.reported.has(issue.identifier))
      unreadable(issue, failureText(error), found, [error]);
  }
  return found;
}

/** An item whose queue metadata could not be read, or named no assigner: the walk's claims below it are unknown. */
function unreadable(
  issue: PoolIssue,
  why: string,
  found: Found,
  thrown: [] | [cause: unknown] = [],
): void {
  itemFailed(found, ...thrown);
  found.unplaced.push({
    ...itemOf(issue),
    record: "tracker",
    reason: `the queue metadata could not be read: ${why}`,
  });
}

/** Read what a node needs and place it: held with why, a candidate, or an epic whose children come next. */
async function placeNode(
  ctx: WalkContext,
  node: Pending,
  found: Found,
): Promise<void> {
  const { tracker, identity, options, view } = ctx;
  const { issue } = node;
  const unplace = unplacer(issue, options.trackerNamespace, found);
  if (isEpicPickup(issue) && !issue.hasOpenChildren)
    return placeEpicWithoutOpenChildren(ctx, node, unplace);
  if (node.acceptanceOnly && !epicBelongsHere(issue, options)) return;
  const carried = carriedRelations(view, issue.identifier);
  const meta = await nodeMetadata(ctx, node, carried);
  // A kept no-assigner answer is reported as the item's unreadable row.
  if (meta.noAssigner !== undefined && !node.acceptanceOnly)
    return void unreadable(issue, meta.noAssigner, found);
  const initialHold = nodeHold(node, meta, identity, options, tracker);
  if (node.acceptanceOnly || initialHold !== null)
    return placeHeldNode(ctx, node, meta, found, unplace, initialHold);
  await placeCandidate(ctx, node, meta, found, unplace, carried);
}

/** Without open children, an epic either awaits acceptance or still needs a child. */
function placeEpicWithoutOpenChildren(
  ctx: WalkContext,
  node: Pending,
  unplace: Unplace,
): void {
  const { options, tracker, identity, cache, view } = ctx;
  const { issue } = node;
  if (issue.hasChildren !== true) {
    if (!node.acceptanceOnly) unplace(EPIC_PICKUP_REASON);
    return;
  }
  if (epicBelongsHere(issue, options)) {
    noteFinished(
      ctx,
      node,
      false,
      async () => (await assigner(tracker, issue, identity, cache, view)).by,
    );
    return;
  }
  if (
    unlabeledOutcome(issue.labels, options.repoScope, options.unlabeled) ===
    "hold"
  )
    unplace(NEEDS_REPOSITORY_LABEL, "needs-repository-label");
}

/** A held node may reveal a finished epic while its children stay out of pickup. */
async function placeHeldNode(
  ctx: WalkContext,
  node: Pending,
  meta: Metadata,
  found: Found,
  unplace: Unplace,
  hold: string | null,
): Promise<void> {
  // An unreadable description leaves the claims below the node unknown.
  if (meta.description === null) itemFailed(found);
  else if (
    (node.acceptanceOnly || hold === null || hold === PERSON_HOLD) &&
    node.planHold === undefined &&
    meta.children.length > 0 &&
    (await enqueueChildren(ctx, node, meta, found))
  )
    return;
  if (hold !== null) {
    // Nobody is asked to start an epic read for its acceptance, so only a failed read is shown.
    if (!node.acceptanceOnly || meta.description === null) unplace(hold);
  } else if (meta.children.length === 0 && node.issue.hasOpenChildren)
    unreadChildren(found, unplace);
}

/** Apply live blockers and queue authority before admitting a leaf or walking its children. */
async function placeCandidate(
  ctx: WalkContext,
  node: Pending,
  meta: Metadata,
  found: Found,
  unplace: Unplace,
  carried: ReturnType<typeof carriedRelations>,
): Promise<void> {
  const { identity, options, view } = ctx;
  const { issue } = node;
  const open = await openBlockers(
    (k) => view.pool(k),
    carried ?? meta.relations,
  );
  const candidate = candidateOf(node, meta, identity, open);
  candidate.factory = options.factory?.identity === identity;
  const read = view.held(issue.identifier);
  if (read !== undefined && read.parent !== undefined)
    candidate.queueRead = { relations: read.relations, parent: read.parent };
  const held = await heldReason(ctx, node, candidate, open, found);
  if (held !== null) {
    if (
      meta.children.length > 0 &&
      (await enqueueChildren(ctx, node, meta, found))
    )
      return;
    return void unplace(held);
  }
  if (meta.children.length > 0) {
    await enqueueChildren(ctx, node, meta, found, candidate);
    return;
  }
  if (issue.hasOpenChildren) return unreadChildren(found, unplace);
  await placeLeaf(ctx, candidate, found, unplace, node.released);
}

type Unplace = (reason: string, cause?: "needs-repository-label") => void;

function unreadChildren(found: Found, unplace: Unplace): void {
  itemFailed(found);
  unplace("the epic reports open children but its children cannot be read");
}

/** Records an item the walk could not place, with the namespace it was read from. */
function unplacer(
  issue: PoolIssue,
  namespace: string | undefined,
  found: Found,
): Unplace {
  return (reason, cause) => {
    found.unplaced.push({
      ...itemOf(issue),
      record: "tracker",
      reason,
      ...(cause === undefined ? {} : { cause }),
      ...(namespace === undefined ? {} : { source: namespace }),
    });
  };
}

/** A node with no children: left out, held for its repository label or parent, or a candidate. */
async function placeLeaf(
  ctx: WalkContext,
  candidate: Candidate,
  found: Found,
  unplace: Unplace,
  released?: boolean,
): Promise<void> {
  const { tracker, options, cache, view } = ctx;
  const { issue } = candidate;
  if (
    !readyForWalk(issue, tracker, options, released) ||
    otherRepoLabel(issue.labels, options.repoScope) !== null
  )
    return;
  const unlabeled = unlabeledOutcome(
    issue.labels,
    options.repoScope,
    options.unlabeled,
  );
  if (unlabeled === "hold")
    return void unplace(NEEDS_REPOSITORY_LABEL, "needs-repository-label");
  if (unlabeled === "leave") return;
  const parentHold = await servedParentHold(
    tracker,
    issue,
    cache,
    options.executionPlanBlock,
    view,
    options.mergeEvidence,
    options.personHold,
    ctx.planNeeds,
  );
  if (parentHoldUnread(parentHold)) itemFailed(found);
  if (parentHold !== null) return void unplace(parentHold);
  const steps = await servedParentSteps(tracker, candidate.issue, cache, view);
  if (steps === null) {
    itemFailed(found);
    return void unplace("the epic ancestry cannot be read");
  }
  const chain = chainOf(steps, candidate.ancestors);
  if (chain.length > 0) candidate.ancestors = chain;
  found.candidates.push(candidate);
}

function nodeHold(
  node: Pending,
  meta: Metadata,
  identity: string,
  options: ServedOptions,
  tracker: Pick<Tracker, "stateName">,
): string | null {
  if (node.planHold) {
    node.planNote?.();
    return node.planHold;
  }
  if (parkedOnPerson(node.issue, tracker, options, true)) return PERSON_HOLD;
  if (
    node.ancestor === undefined &&
    node.pull === undefined &&
    meta.by?.trusted !== true
  )
    return `assignment to ${identity} was not made by a repository writer`;
  return meta.description === null
    ? "the epic description cannot be read"
    : null;
}

function candidateOf(
  node: Pending,
  meta: Metadata,
  identity: string,
  open: readonly OpenBlocker[],
): Candidate {
  return {
    issue: node.issue,
    identity,
    by: meta.by?.name ?? node.by ?? "",
    ancestor: node.ancestor,
    ...(node.ancestors === undefined ? {} : { ancestors: node.ancestors }),
    blockers: open.map((b) => b.key),
    ...(node.pull === undefined ? {} : { blockingFor: node.pull.root }),
    ...(node.epicOrder === undefined ? {} : { epicOrder: node.epicOrder }),
    unblocks: meta.relations.filter((r) => r.type === "blocks").length,
  };
}

/** Why a node starts nothing now; one held only by open blockers queues the blockers it may pull forward. */
async function heldReason(
  ctx: WalkContext,
  node: Pending,
  candidate: Candidate,
  open: readonly OpenBlocker[],
  found: Found,
): Promise<string | null> {
  const { tracker, options, cache, view } = ctx;
  const held = queueHold(candidate, options);
  if (held === null || open.length === 0 || candidate.factory) return held;
  if (queueHold({ ...candidate, blockers: [] }, options) !== null) return held;
  // An item behind its epic's human gate authorizes no work, its blockers' included: the served item and each pulled item between.
  const parentHold = await servedParentHold(
    tracker,
    node.issue,
    cache,
    options.executionPlanBlock,
    view,
    options.mergeEvidence,
    options.personHold,
    ctx.planNeeds,
  );
  if (parentHoldUnread(parentHold)) itemFailed(found);
  if (parentHold !== null) return parentHold;
  // The blocked node's own tracker epics reach every blocker pulled for it, whether or not the walk passed through them.
  const steps = await servedParentSteps(tracker, node.issue, cache, view);
  if (steps === null) {
    itemFailed(found);
    return "the epic ancestry cannot be read";
  }
  const chain = chainOf(steps, node.ancestors);
  const origin =
    node.pull === undefined
      ? undefined
      : {
          ...node.pull,
          rootAncestors: [
            ...(node.pull.rootAncestors ?? []),
            ...chain.filter(
              (k) => !(node.pull?.rootAncestors ?? []).includes(k),
            ),
          ],
        };
  const pull = pullBlockers(
    node.issue,
    origin,
    { ancestor: node.ancestor, ancestors: chain },
    open,
    {
      hitl: options.hitl,
      manualOps: options.manualOps,
      repoScope: options.repoScope,
      canAssign: tracker.assignUnassigned !== undefined,
      startRefusal: (item) => servedStartRefusal(item, tracker, options),
      blockedState: (item) =>
        tracker.stateName("blocked", item.nativeType ?? null),
    },
  );
  // A tracker that cannot assign without replacing a concurrent assignee refuses the claim, so no launch is spent on it; each blocker is still explained.
  if (pull.pulled.length > 0 && tracker.assignUnassigned === undefined)
    return `${pull.reason}; this issue service cannot assign a blocker on its own, so a person assigns it`;
  found.pending.push(...pulledNodes(pull, ctx.seen, candidate.by));
  return pull.reason;
}
