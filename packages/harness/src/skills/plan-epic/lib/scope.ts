/**
 * The mechanical signs that a not-started child may not be needed for its
 * epic's designed scope (ADR-0031). A sign is evidence for a person to
 * weigh, never a proof: the planner only reports a candidate, and a move
 * is always an approval row.
 *
 * - **priority-rule**: the child's live priority is nonzero and below the
 *   baseline the priority rule gives the epic's children (the epic's
 *   priority one step down, never below Low), and so is the priority the
 *   rule derives for it after overrides and blocker promotion. Promotion
 *   removes this sign when it brings the derived priority to the baseline or
 *   higher.
 * - **outside-work**: a live `blocks` relation reaches it from an issue
 *   outside the epic that is not finished.
 */

import { type Edge, findCycle, pointsOf, restrict } from "./graph.ts";
import {
  type Child,
  isTerminal,
  type Plan,
  type Snapshot,
  type StateRef,
} from "./model.ts";
import { derivePriorities } from "./priority.ts";
import type { PlanEpicScope } from "./settings.ts";

/** The state categories of a child that has not started. */
const NOT_STARTED_TYPES: readonly string[] = ["triage", "backlog", "unstarted"];

/** Whether a tracker state is a not-started one (never started, in review, blocked, waiting on an operator or parked). */
export function isNotStarted(state: StateRef): boolean {
  return NOT_STARTED_TYPES.includes(state.type);
}

/** The priority the rule gives a child off the critical path, which is the baseline a candidate falls below; `null` for an epic with no priority. */
function priorityBaseline(epicPriority: number): number | null {
  return epicPriority >= 1 && epicPriority <= 4
    ? Math.min(epicPriority + 1, 4)
    : null;
}

export type CandidateSign = "priority-rule" | "outside-work";

export interface ScopeCandidate {
  issue: string;
  signs: CandidateSign[];
  /** One plain-language line per sign. */
  evidence: string[];
}

/** The issues outside the epic that block `child` and are not finished. */
function outsideBlockers(snap: Snapshot, child: Child): string[] {
  const inside = new Set(snap.children.map((c) => c.identifier));
  inside.add(snap.epic.identifier);
  return child.inverseRelations
    .filter(
      (r) =>
        r.type === "blocks" &&
        !inside.has(r.other.identifier) &&
        !isTerminal(r.other.state),
    )
    .map((r) => r.other.identifier);
}

/** What the priority sign reads: the epic's priority, the open children the rule covers, and the plan's edges and overrides. */
export interface PriorityBasis {
  epicPriority: number;
  open: string[];
  edges: Edge[];
  overrides: Plan["priorityOverrides"];
}

function derivedPriorities(
  snap: Snapshot,
  basis: PriorityBasis,
): Map<string, number> | null {
  if (priorityBaseline(basis.epicPriority) === null) return null;
  // A cycle is its own finding; the rule has no order to derive over it.
  if (findCycle(basis.open, restrict(basis.open, basis.edges)) !== null)
    return null;
  const byId = new Map(snap.children.map((c) => [c.identifier, c]));
  const derived = derivePriorities({
    epicPriority: basis.epicPriority,
    nodes: basis.open,
    edges: basis.edges,
    weight: (n) => pointsOf(byId.get(n)?.size ?? null),
    overrides: basis.overrides,
  });
  return new Map([...derived].map(([k, d]) => [k, d.priority]));
}

const priorityName = (n: number) =>
  ["none", "Urgent", "High", "Medium", "Low"][n] ?? String(n);

function prioritySign(
  child: Child,
  baseline: number | null,
  derived: Map<string, number> | null,
): string | null {
  const rule = derived?.get(child.identifier);
  if (
    baseline === null ||
    rule === undefined ||
    child.priority === 0 ||
    child.priority <= baseline ||
    rule <= baseline
  )
    return null;
  return `its priority is ${priorityName(child.priority)}, below the ${priorityName(baseline)} the rule gives the epic's other children, and the rule derives ${priorityName(rule)} for it`;
}

/**
 * The not-started open children that carry a sign the `signs` setting counts.
 * A child that has started is never a candidate: moving it would not reduce
 * work in progress.
 */
export function scopeCandidates(
  snap: Snapshot,
  scope: Pick<PlanEpicScope, "signs">,
  basis: PriorityBasis,
): ScopeCandidate[] {
  if (scope.signs === "none") return [];
  const baseline = priorityBaseline(basis.epicPriority);
  const derived = derivedPriorities(snap, basis);
  const open = new Set(basis.open);
  const out: ScopeCandidate[] = [];
  for (const child of snap.children) {
    if (!open.has(child.identifier) || !isNotStarted(child.state)) continue;
    const signs: CandidateSign[] = [];
    const evidence: string[] = [];
    const byPriority =
      scope.signs !== "outside_work"
        ? prioritySign(child, baseline, derived)
        : null;
    if (byPriority !== null) {
      signs.push("priority-rule");
      evidence.push(byPriority);
    }
    const outside =
      scope.signs !== "priority_rule" ? outsideBlockers(snap, child) : [];
    if (outside.length > 0) {
      signs.push("outside-work");
      evidence.push(`it waits on ${outside.join(", ")}, outside the epic`);
    }
    if (signs.length > 0)
      out.push({ issue: child.identifier, signs, evidence });
  }
  return out;
}
