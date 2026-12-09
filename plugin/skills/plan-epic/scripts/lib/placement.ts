/**
 * Children added after the plan was rendered, and what the plan holds back
 * until a person has seen them. A new child is **placed**: it sits in a lane
 * of its own with no edge (plans default to parallel), and is held as a human
 * gate until a planning session has read it against its open siblings, so an
 * open step with no blocking edge never becomes eligible unexamined.
 *
 * The holds are not part of plan.json's `gates`. They are derived here, by
 * the **effective plan**: the plan with the holds added (and, in a
 * provisional render, the rows still awaiting approval left out). The
 * renderer, the block and the check of the edges read the effective plan, so
 * the one transformation answers every question about what a reader of the
 * section may start.
 */

import {
  carriesHumanLabel,
  isTerminal,
  type Plan,
  type PlanEdge,
  type Row,
  type Snapshot,
} from "./model.ts";

/** The reason the section gives for a child added after planning that no session has assessed yet. */
export const PLACED_HOLD_REASON =
  "added after planning; held until a planning session assesses it against its open siblings";

/** The reason the section gives for a child touched by a change that still awaits approval. */
export const PENDING_HOLD_REASON =
  "held until the approval of its pending plan change";

/** The reason for a placed child touched by such a change: it also says the child was added after planning, so planning again places it again. */
export const PENDING_PLACED_HOLD_REASON =
  "added after planning; held until the approval of its pending plan change";

/** The lane of a child whose move awaits approval, in a provisional render only. */
export const PENDING_MOVE_LANE = "Pending scope move";

/** The lane a placed child sits in until a session gives it a better one. */
export const placedLaneName = (issue: string): string =>
  `${issue} — added after planning`;

/** Whether `reason` is one of the planner's own holds, never carried back into plan.json. */
export const isPlannerHold = (reason: string): boolean =>
  reason === PLACED_HOLD_REASON ||
  reason === PENDING_HOLD_REASON ||
  reason === PENDING_PLACED_HOLD_REASON;

const edgeKey = (e: { from: string; to: string }) => `${e.from}>${e.to}`;

/** What the rows still awaiting approval touch. */
interface Pending {
  edges: Set<string>;
  priorities: Set<string>;
  moved: Set<string>;
  touched: Set<string>;
}

function pendingOf(rows: readonly Row[]): Pending {
  const p: Pending = {
    edges: new Set(),
    priorities: new Set(),
    moved: new Set(),
    touched: new Set(),
  };
  for (const { op } of rows) {
    if (op.op === "addBlocks") {
      p.edges.add(edgeKey(op));
      p.touched.add(op.from).add(op.to);
    } else if (op.op === "setPriority") {
      p.priorities.add(op.issue);
      p.touched.add(op.issue);
    } else if (op.op === "move") {
      p.moved.add(op.issue);
      p.touched.add(op.issue);
    } else if (op.op === "removeRelation") {
      // A relation a move leaves behind is removed with the move, not before.
      p.touched.add(op.from).add(op.to);
    }
  }
  return p;
}

/** The plan as a reader of the section must see it. */
export function effectivePlan(
  snap: Snapshot,
  plan: Plan,
  pending: readonly Row[] = [],
): Plan {
  const closing = new Set(plan.closures.map((c) => c.issue));
  const open = new Map(
    snap.children
      .filter((c) => !isTerminal(c.state) && !closing.has(c.identifier))
      .map((c) => [c.identifier, c]),
  );
  const held = new Set((plan.gates ?? []).map((g) => g.issue));
  const gates = [...(plan.gates ?? [])];
  const hold = (issue: string, reason: string) => {
    const child = open.get(issue);
    if (
      child === undefined ||
      held.has(issue) ||
      carriesHumanLabel(child.labels, snap.settings.hitlLabel)
    )
      return;
    held.add(issue);
    gates.push({ issue, gate: "human", reason });
  };
  for (const p of plan.placed ?? [])
    if (!p.assessed) hold(p.issue, PLACED_HOLD_REASON);
  if (pending.length === 0 && gates.length === (plan.gates ?? []).length)
    return plan;
  const out = pendingOf(pending);
  const placed = new Set((plan.placed ?? []).map((p) => p.issue));
  for (const issue of [...out.touched].sort((a, b) => a.localeCompare(b)))
    hold(
      issue,
      placed.has(issue) ? PENDING_PLACED_HOLD_REASON : PENDING_HOLD_REASON,
    );
  const laneless = [...out.moved]
    .filter((issue) => open.has(issue))
    .sort((a, b) => a.localeCompare(b));
  return {
    ...plan,
    edges: plan.edges.filter((e) => !out.edges.has(edgeKey(e))),
    priorityOverrides: plan.priorityOverrides.filter(
      (o) => !out.priorities.has(o.issue),
    ),
    lanes:
      laneless.length === 0
        ? plan.lanes
        : [...plan.lanes, { name: PENDING_MOVE_LANE, issues: laneless }],
    gates: gates.sort((a, b) => a.issue.localeCompare(b.issue)),
    moves: (plan.moves ?? []).filter((m) => !out.moved.has(m.issue)),
  };
}

/**
 * The gated rows when every one of them is a placement row (an edge for a
 * placed child, a placed child's priority), a scope move or the removal of a
 * relation a moved child leaves behind, so a provisional
 * render may leave exactly them out; `null` when any other kind of row waits
 * for approval, or none does.
 */
export function provisionalRows(
  rows: readonly Row[],
  plan: Plan,
): Row[] | null {
  const gated = rows.filter((r) => r.needsApproval);
  if (gated.length === 0) return null;
  const placed = new Set((plan.placed ?? []).map((p) => p.issue));
  const moving = new Set((plan.moves ?? []).map((m) => m.issue));
  const placement = (r: Row): boolean => {
    const o = r.op;
    if (o.op === "move") return true;
    if (o.op === "removeRelation")
      return moving.has(o.from) || moving.has(o.to);
    if (o.op === "addBlocks") return placed.has(o.from) || placed.has(o.to);
    return o.op === "setPriority" && placed.has(o.issue);
  };
  return gated.every(placement) ? gated : null;
}

/** Whether an edge touches a child added after planning: such an edge always needs approval. */
export function touchesPlaced(plan: Plan, e: Pick<PlanEdge, "from" | "to">) {
  return (plan.placed ?? []).some(
    (p) => p.issue === e.from || p.issue === e.to,
  );
}

/** The reason suffix of an edge row for a child added after planning. */
export const PLACED_EDGE_NOTE =
  "an edge for a child added after planning, which a person confirms";

/** What the report says of one placed child. */
export interface PlacedReport {
  issue: string;
  assessed: boolean;
  /** The lane it sits in, `null` when none lists it. */
  lane: string | null;
  /** The lane holds no other child. */
  ownLane: boolean;
  /** Plan edges that touch it. */
  edges: string[];
}

export function placedReport(snap: Snapshot, plan: Plan): PlacedReport[] {
  const open = new Set(snap.children.map((c) => c.identifier));
  return (plan.placed ?? [])
    .filter((p) => open.has(p.issue))
    .map((p) => {
      const lane = plan.lanes.find((l) => l.issues.includes(p.issue)) ?? null;
      return {
        issue: p.issue,
        assessed: p.assessed,
        lane: lane?.name ?? null,
        ownLane: lane !== null && lane.issues.length === 1,
        edges: plan.edges
          .filter((e) => e.from === p.issue || e.to === p.issue)
          .map(edgeKey),
      };
    });
}

/** What a placed child's lane and edges say, in words. */
function standing(r: PlacedReport): string {
  const lane = r.ownLane
    ? `in a lane of its own${r.lane === null ? "" : ` ("${r.lane}")`}`
    : `in the lane "${r.lane ?? "none"}"`;
  if (r.edges.length === 0)
    return `${lane} with no edge${r.ownLane ? ", which a person can change by giving it one" : ""}`;
  return `${lane}, with edges ${r.edges.join(", ")}`;
}

/** The report's lines for the placed children: each named, with whether it was assessed and whether it still stands alone. */
export function formatPlaced(report: readonly PlacedReport[]): string[] {
  if (report.length === 0) return [];
  const lines = report.map(
    (r) =>
      `- ${r.issue}: ${r.assessed ? "assessed" : "not assessed, so held as a human gate until a planning session assesses it"}; ${standing(r)}`,
  );
  return ["### Added after planning", "", ...lines, ""];
}
