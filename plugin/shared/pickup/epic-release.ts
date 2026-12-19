/**
 * An epic released for work: its own state is one `do_item.claim_from` lets
 * work start from, or `in_progress` (the parent-status roll-up moves an epic
 * there once its first child starts, and the remaining siblings stay
 * eligible). A not-started child of a released epic is eligible as if it
 * were in the epic's start state, so a person who moves the epic need not
 * move each child too. A child epic released this way releases its own
 * children, level by level from the epic the work is assigned through.
 *
 * The release only adds eligibility. A child in the tracker's `blocked`
 * state, or in any started or closed state, is not released; its holds, its
 * blockers and its epic's execution plan still apply where they always do.
 * Without `claim_from` every not-started child is already eligible, so
 * nothing is released.
 */
import { blockedStateRefusal, canonicalStatesOf } from "./claim.ts";
import type { CanonicalState, Tracker } from "../tracker/port.ts";

type StateNames = Pick<Tracker, "stateName">;

interface Stated {
  identifier: string;
  state: { name: string; type: string };
  nativeType?: string | null | undefined;
}

const NOT_STARTED = ["triage", "backlog", "unstarted"];

/** Not started and outside the tracker's `blocked` state: what a release can lift. */
export function notStarted(tracker: StateNames, item: Stated): boolean {
  return (
    NOT_STARTED.includes(item.state.type) &&
    blockedStateRefusal(
      tracker,
      item.identifier,
      item.state.name,
      item.nativeType ?? null,
    ) === null
  );
}

/**
 * Whether a release can lift `claim_from` for this child: not started,
 * outside `blocked`, and in a status that maps to some canonical state, so a
 * side state with its own name (a parking status) is never started by
 * accident.
 */
export function releasable(tracker: StateNames, child: Stated): boolean {
  return (
    notStarted(tracker, child) &&
    canonicalStatesOf(tracker, child.state.name, child.nativeType ?? null)
      .length > 0
  );
}

/** Whether an epic's own state releases its not-started children. */
export function releasesChildren(
  tracker: StateNames,
  epic: Stated,
  claimFrom: readonly CanonicalState[] | null,
): boolean {
  if (claimFrom === null) return false;
  if (!NOT_STARTED.includes(epic.state.type) && epic.state.type !== "started")
    return false;
  const context = epic.nativeType ?? null;
  if (
    blockedStateRefusal(tracker, epic.identifier, epic.state.name, context) !==
    null
  )
    return false;
  const states = canonicalStatesOf(tracker, epic.state.name, context);
  return (
    states.includes("in_progress") || states.some((s) => claimFrom.includes(s))
  );
}

/**
 * The walk's step down one level: whether the children of `epic` are
 * released, by its own state or, while it is itself releasable (a release
 * lifts only a not-started child outside `blocked` in a status that maps
 * to a canonical state), by the epic above it (`aboveReleased`).
 */
export function releasedBelow(
  tracker: StateNames,
  epic: Stated,
  aboveReleased: boolean,
  claimFrom: readonly CanonicalState[] | null,
): boolean {
  return (
    releasesChildren(tracker, epic, claimFrom) ||
    (aboveReleased && releasable(tracker, epic))
  );
}

/**
 * Whether `key`'s epics, read live from its parent up to `ancestor` (the
 * epic its assignment is inherited through), release it. The chain up to
 * `ancestor` is established before any release counts: an unreadable link,
 * a cycle, an ancestry deeper than 100 levels, or one that never reaches
 * `ancestor` releases nothing, as does a release that would have to pass
 * through an epic it cannot lift.
 */
export async function releasedByAncestry(
  tracker: Pick<Tracker, "getIssue" | "poolIssue" | "stateName">,
  key: string,
  ancestor: string,
  claimFrom: readonly CanonicalState[] | null,
): Promise<boolean> {
  if (claimFrom === null) return false;
  const seen = new Set<string>();
  const epics: Stated[] = [];
  let current = key;
  for (;;) {
    const parent = (await tracker.getIssue(current))?.parent?.identifier;
    if (parent === undefined || seen.has(parent) || seen.size >= 100)
      return false;
    seen.add(parent);
    const epic = await tracker.poolIssue(parent);
    if (epic === null || epic.truncated.length > 0) return false;
    epics.push(epic);
    if (parent === ancestor)
      return epics.some((read) => releasesChildren(tracker, read, claimFrom));
    if (!releasable(tracker, epic)) return false;
    current = parent;
  }
}
