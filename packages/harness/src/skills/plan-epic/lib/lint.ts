/**
 * Mechanical findings over a live snapshot — everything about an epic's
 * health that needs no judgment to detect. The planner reads these before
 * writing plan.json; the changeset turns the actionable ones into rows.
 */

import { Defect } from "../../../../../../plugin/shared/errors.ts";
import { readExecutionPlan } from "../../../shared/pickup/execution-plan.ts";
import { currentMs, parseMs } from "../../../../../../plugin/shared/time.ts";
import type { SizeRange } from "../../../../../../plugin/shared/drive/size-budget.ts";
import { sizeBudgetWarning } from "../../../../../../plugin/shared/drive/size-budget.ts";
import { findCycle } from "./graph.ts";
import {
  type Child,
  type Finding,
  isAbandoned,
  isOpsPending,
  isTerminal,
  PRIORITY_NAMES,
  type Relation,
  type Snapshot,
} from "./model.ts";
import { isNotStarted, scopeCandidates } from "./scope.ts";
import { DEFAULT_SCOPE, type PlanEpicScope } from "./settings.ts";
import {
  liveBlockEdges,
  liveRenderHash,
  liveStructureHash,
  readStamp,
  recoverPlan,
} from "./render.ts";

type Stamp = NonNullable<ReturnType<typeof readStamp>>;
type Options = {
  nowMs?: number;
  maxAgeDays?: number;
  /** `plan_epic.scope`; the defaults when absent. */
  scope?: PlanEpicScope;
  /** `pull_requests.size_budget`. */
  sizeBudget?: number | null | undefined;
  /** `pull_requests.size_ranges`. */
  sizeRanges?: SizeRange[] | undefined;
};

function epicFindings(snap: Snapshot): Finding[] {
  const f: Finding[] = [];
  if (!snap.epic.labels.includes(snap.settings.epicLabel))
    f.push({
      code: "not-labelled-epic",
      severity: "info",
      message: `${snap.epic.identifier} lacks the \`${snap.settings.epicLabel}\` label — add it only if every condition of the label taxonomy's epic flag holds (at least two sub-issues, the reporting unit, an outcome body)`,
    });
  if (snap.epic.priority === 0)
    f.push({
      code: "epic-no-priority",
      severity: "warn",
      message:
        "the epic has no priority — the priority rule derives every child from it; set plan.epicPriority",
    });
  if (snap.children.length < 2)
    f.push({
      code: "too-few-children",
      severity: "warn",
      message: `${snap.children.length} sub-issue(s) — an epic coordinates at least two`,
    });
  return f;
}

function cycleFindings(snap: Snapshot, openIds: Set<string>): Finding[] {
  const blockEdges = liveBlockEdges(snap);
  const cycleNodes = new Set(openIds);
  for (const e of blockEdges) {
    cycleNodes.add(e.from);
    cycleNodes.add(e.to);
  }
  const cycle = findCycle([...cycleNodes], blockEdges);
  return cycle
    ? [
        {
          code: "cycle",
          severity: "error",
          message: `live blockers form a cycle: ${cycle.join(" → ")}`,
        },
      ]
    : [];
}

/** What one blocker of an open child says: stale, or outside the epic and maybe less urgent. */
function blockerFinding(
  c: Child,
  r: Relation,
  openIds: Set<string>,
): Finding | null {
  if (isAbandoned(r.other.state))
    return {
      code: "blocked-by-canceled",
      severity: "warn",
      issue: c.identifier,
      message: `blocked by ${r.other.identifier}, which is ${r.other.state.name} — the edge is stale; re-point it at the work that superseded it, or drop it`,
    };
  if (isTerminal(r.other.state) || openIds.has(r.other.identifier)) return null;
  const inverted =
    c.priority !== 0 &&
    (r.other.priority === 0 || r.other.priority > c.priority);
  return {
    code: inverted ? "external-priority-inversion" : "external-blocker",
    severity: inverted ? "warn" : "info",
    issue: c.identifier,
    message: `blocked by ${r.other.identifier} outside the epic (${r.other.state.name}, ${PRIORITY_NAMES[r.other.priority]})${inverted ? ` — less urgent than this ${PRIORITY_NAMES[c.priority]} child` : ""}`,
  };
}

/** What the ops check said about a child waiting on an operator step. */
function opsFinding(snap: Snapshot, c: Child): Finding {
  const check = snap.opsChecks[c.identifier];
  if (check?.status === "complete")
    return {
      code: "ops-pending-closable",
      severity: "warn",
      issue: c.identifier,
      message: `waiting on an operator step, and the ops check says it is complete (${check.evidence}) — close as done`,
    };
  if (check?.status === "incomplete")
    return {
      code: "ops-pending-open",
      severity: "info",
      issue: c.identifier,
      message: `waiting on an operator step, and the ops check says it is not complete${check.evidence ? ` (${check.evidence})` : ""} — it stays open`,
    };
  return {
    code: "ops-pending-unchecked",
    severity: "info",
    issue: c.identifier,
    message: `waiting on an operator step, and no ops check answered (${check?.status === "unchecked" ? check.reason : "none ran"}) — the planner never closes it; verify it by hand`,
  };
}

function sizeBudgetFinding(c: Child, options: Options): Finding | null {
  const warning = sizeBudgetWarning(
    options.sizeRanges ?? [],
    c.size,
    options.sizeBudget ?? null,
  );
  return warning === null
    ? null
    : {
        code: "size-over-budget",
        severity: "warn",
        issue: c.identifier,
        message: warning,
      };
}

function openChildFindings(
  snap: Snapshot,
  c: Child,
  openIds: Set<string>,
  options: Options,
): Finding[] {
  const f: Finding[] = [];
  if (c.size === null)
    f.push({
      code: "no-size",
      severity: "warn",
      issue: c.identifier,
      message: "no size — weighed as medium on the critical path; size it",
    });
  const sizeFinding = sizeBudgetFinding(c, options);
  if (sizeFinding !== null) f.push(sizeFinding);
  if (c.childCount > 0)
    f.push({
      code: "nested-parent",
      severity: "info",
      issue: c.identifier,
      message:
        "has sub-issues of its own — plan it as one unit here, or run /jig:plan-epic on it separately",
    });
  for (const r of c.inverseRelations) {
    if (r.type !== "blocks") continue;
    const found = blockerFinding(c, r, openIds);
    if (found) f.push(found);
  }
  if (isOpsPending(snap, c.state)) f.push(opsFinding(snap, c));
  return f;
}

/** A canceled child that still blocks something open is a stale edge. */
function canceledBlockerFindings(
  snap: Snapshot,
  openIds: Set<string>,
): Finding[] {
  const f: Finding[] = [];
  for (const c of snap.children.filter((child) => isAbandoned(child.state)))
    for (const r of c.relations)
      if (r.type === "blocks" && !openIds.has(r.other.identifier))
        f.push({
          code: "blocked-by-canceled",
          severity: "warn",
          issue: c.identifier,
          message: `${c.identifier} is canceled but still blocks ${r.other.identifier} — the edge is stale and will be removed`,
        });
  return f;
}

/** A structurally current plan older than the threshold still wants a look. */
function agedFinding(stamp: Stamp, options: Options): Finding | null {
  const days = options.maxAgeDays ?? 30;
  if (!Number.isFinite(days) || days < 0)
    throw new Defect("maxAgeDays must be a non-negative finite number");
  const planned = stamp.planned === null ? Number.NaN : parseMs(stamp.planned);
  if (
    Number.isFinite(planned) &&
    (options.nowMs ?? currentMs()) - planned > days * 86_400_000
  )
    return {
      code: "plan-aged",
      severity: "warn",
      message: `plan was last changed ${stamp.planned}; review comments and scope even though the graph still matches`,
    };
  return null;
}

function planFindings(snap: Snapshot, options: Options): Finding[] {
  const stamp = readStamp(snap.epic.description);
  if (!stamp)
    return [
      {
        code: /^#{1,3}\s*Execution Plan\s*$/m.test(snap.epic.description)
          ? "plan-unstamped"
          : "plan-missing",
        severity: "warn",
        message: "no /jig:plan-epic-rendered plan in the description",
      },
    ];
  // Two independent ways a stamped plan goes stale: the live GRAPH moved
  // (structure hash), or a human edited the rendered BODY while leaving the
  // stamp line untouched (render hash) — `computeChangeset`'s own
  // `stampTrustworthy` check already catches the second; lint used to check
  // only the first, so a hand edit that didn't touch structure read as a
  // current plan here even though the next `propose` would show drift.
  const handEdited = liveRenderHash(snap.epic.description) !== stamp.render;
  const structStale = stamp.structure !== liveStructureHash(snap);
  if (handEdited || structStale)
    return [
      {
        code: "plan-stale",
        severity: "warn",
        message: handEdited
          ? "the plan body was hand-edited since it was last rendered — re-run /jig:plan-epic to see the drift"
          : "open sub-issues, sizes or blockers changed since the plan was rendered",
      },
    ];
  const aged = stamp.planned ? agedFinding(stamp, options) : null;
  return aged ? [aged] : [];
}

/**
 * Open children the epic's execution plan block leaves out: the dispatcher
 * holds each until the epic is planned again. A block that cannot be read is
 * its own finding, never a crash.
 */
function blockFindings(snap: Snapshot, open: Child[]): Finding[] {
  let block: ReturnType<typeof readExecutionPlan>;
  try {
    block = readExecutionPlan(
      snap.epic.description,
      snap.settings.executionPlanBlock,
    );
  } catch (error) {
    return [
      {
        code: "plan-block-malformed",
        severity: "warn",
        message: `the ${snap.settings.executionPlanBlock} block cannot be read (${error instanceof Error ? error.message : String(error)}) — run /jig:plan-epic ${snap.epic.identifier} to write it again`,
      },
    ];
  }
  if (block === null) return [];
  const listed = new Set(block.steps.map((s) => s.issue));
  return open
    .filter((c) => !listed.has(c.identifier))
    .map((c) => ({
      code: "not-in-plan",
      severity: "warn",
      issue: c.identifier,
      message: isNotStarted(c.state)
        ? `is not in the epic's execution plan — the dispatcher holds it until the epic is planned again; re-run /jig:plan-epic ${snap.epic.identifier}`
        : `is under way (${c.state.name}) and not in the epic's execution plan — the dispatcher raises no need for a child already started, but the plan does not order it; re-run /jig:plan-epic ${snap.epic.identifier}`,
    }));
}

/** Not-started children that carry a sign the epic's designed scope may not need them (ADR-0031). */
function candidateFindings(
  snap: Snapshot,
  open: Child[],
  scope: PlanEpicScope,
): Finding[] {
  return scopeCandidates(snap, scope, {
    epicPriority: snap.epic.priority,
    open: open.map((c) => c.identifier),
    edges: liveBlockEdges(snap),
    // The overrides a person approved are recorded in the rendered section.
    overrides: recoverPlan(snap.epic.description)?.priorityOverrides ?? [],
  }).map((c) => ({
    code: "scope-candidate",
    severity: "info",
    issue: c.issue,
    message: `has not started and may not be needed for the epic's designed scope: ${c.evidence.join("; ")}. If the epic's goal and criteria are met without it, a move to a follow-up epic is a row for a person to approve${scope.candidates === "report" ? " (plan_epic.scope.candidates is report, so the planner only reports it)" : ""}`,
  }));
}

export function lint(snap: Snapshot, options: Options = {}): Finding[] {
  const open = snap.children.filter((c) => !isTerminal(c.state));
  const openIds = new Set(open.map((c) => c.identifier));
  return [
    ...epicFindings(snap),
    ...cycleFindings(snap, openIds),
    ...open.flatMap((c) => openChildFindings(snap, c, openIds, options)),
    ...canceledBlockerFindings(snap, openIds),
    ...blockFindings(snap, open),
    ...candidateFindings(snap, open, options.scope ?? DEFAULT_SCOPE),
    ...planFindings(snap, options),
  ];
}
