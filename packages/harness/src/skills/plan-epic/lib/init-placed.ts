/**
 * What `init-plan` does with the children added since the last rendered plan:
 * each is **placed**, which the next steps of the planner hold as a human
 * gate until a session has assessed it. A child the prior plan held with the
 * planner's own hold marker is still waiting for that assessment, so it is
 * placed again; the holds themselves are never copied into `plan.json`.
 */

import { liveEdges } from "./changeset.ts";
import type { PlacedChild, Plan, Snapshot } from "./model.ts";
import {
  isPlannerHold,
  PENDING_HOLD_REASON,
  PENDING_MOVE_LANE,
  PENDING_PLACED_HOLD_REASON,
  PLACED_HOLD_REASON,
  placedLaneName,
} from "./placement.ts";
import type { RecoveredPlan } from "./render.ts";

/** What `init-plan` writes for the children added after planning. */
export interface InitPlacement {
  placed: PlacedChild[];
  /** A lane of its own for each new child no live blocker ties to an open sibling. */
  ownLanes: Plan["lanes"];
}

/** The children a provisional render held: for a move, for a change awaiting approval that touched a child added after planning (the near end), and for one that touched an established sibling (the far end). */
function pendingChildren(
  open: string[],
  prior: RecoveredPlan | null,
): { move: string[]; near: string[]; far: string[] } {
  const openSet = new Set(open);
  const move = new Set(
    (prior?.lanes ?? [])
      .filter((l) => l.name === PENDING_MOVE_LANE)
      .flatMap((l) => l.issues),
  );
  const held = (reason: string) =>
    (prior?.gates ?? [])
      .filter((g) => g.reason === reason)
      .map((g) => g.issue)
      .filter((x) => openSet.has(x) && !move.has(x));
  return {
    move: [...move].filter((x) => openSet.has(x)),
    near: held(PENDING_PLACED_HOLD_REASON),
    far: held(PENDING_HOLD_REASON),
  };
}

/**
 * The open children the prior plan did not list, held with the planner's own
 * hold marker for being unassessed, held as a child added after planning
 * whose change awaits approval, or held for a move. Each is placed again, so
 * nothing the earlier plan was holding back becomes eligible unseen. An
 * established sibling at the far end of a pending change is not placed: it
 * is held again only through the re-gated change of the child placed.
 * First planning (no prior plan) has none.
 */
function newChildren(open: string[], prior: RecoveredPlan | null): string[] {
  if (prior === null) return [];
  const listed = new Set(prior.lanes.flatMap((l) => l.issues));
  const pending = pendingChildren(open, prior);
  const waiting = new Set([
    ...prior.gates
      .filter((g) => g.reason === PLACED_HOLD_REASON)
      .map((g) => g.issue),
    ...pending.near,
    ...pending.move,
  ]);
  return open.filter((x) => !listed.has(x) || waiting.has(x));
}

/**
 * What a session must propose again, for `init-plan` to print: the changes the
 * last render held children for are not in this plan. They are not written into
 * `plan.json`, whose notes are rendered and carried forward.
 */
export function pendingNotices(
  open: string[],
  prior: RecoveredPlan | null,
): string[] {
  const pending = pendingChildren(open, prior);
  return [
    ...pending.move.map(
      (x) =>
        `${x} had a move awaiting approval when the plan was last rendered; it is placed again and held; propose the move again in moves if it still applies.`,
    ),
    ...pending.near.map(
      (x) =>
        `${x} had an edge or a priority awaiting approval when the plan was last rendered; it is placed again and held; give the change again if it still applies.`,
    ),
    ...pending.far.map(
      (x) =>
        `${x} was held because a change awaiting approval touched it; that change is not in this plan, so ${x} is no longer held; give the change again if it still applies.`,
    ),
  ];
}

export function placeNewChildren(
  snap: Snapshot,
  open: string[],
  prior: RecoveredPlan | null,
): InitPlacement {
  const fresh = newChildren(open, prior);
  const listed = new Set((prior?.lanes ?? []).flatMap((l) => l.issues));
  const openSet = new Set(open);
  const tied = new Set<string>();
  for (const e of liveEdges(snap))
    if (openSet.has(e.from) && openSet.has(e.to)) {
      tied.add(e.from);
      tied.add(e.to);
    }
  return {
    placed: fresh.map((issue) => ({ issue, assessed: false })),
    ownLanes: fresh
      .filter((issue) => !listed.has(issue) && !tied.has(issue))
      .map((issue) => ({ name: placedLaneName(issue), issues: [issue] })),
  };
}

/** The recovered lanes without the planner's own provisional lane, whose members the session places again. */
export function recoveredLanes(prior: RecoveredPlan | null): Plan["lanes"] {
  return (prior?.lanes ?? []).filter((l) => l.name !== PENDING_MOVE_LANE);
}

/** The recovered gates a session wrote: never one of the planner's own holds. */
export function recoveredGates(
  prior: RecoveredPlan | null,
): NonNullable<Plan["gates"]> {
  return (prior?.gates ?? []).filter((g) => !isPlannerHold(g.reason));
}
