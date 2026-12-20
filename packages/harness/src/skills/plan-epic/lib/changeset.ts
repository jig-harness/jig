/**
 * snapshot + plan → changeset. The approval split is the one planner settled:
 *
 * - **applies on its own** — wiring a planned dependency edge as a `blocks`
 *   relation (a conflict edge is never wired: it lives in the plan only),
 *   removing a blocker whose source was canceled, re-rendering this skill's
 *   own plan section (or adding one where none exists);
 * - **needs the one approval act** — every closure, every priority change,
 *   removing a live blocker the plan dropped, and replacing a plan section
 *   this skill did not write.
 *
 * Declining an approval row is done by amending plan.json (drop the closure,
 * add a priority override, keep the edge) and proposing again — never by
 * applying half a changeset, which would leave the rendered plan describing a
 * state the tracker does not have. {@link digest} is what binds an approval to the
 * exact rows that were shown.
 */

import { createHash } from "node:crypto";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import { pointsOf, stronglyConnectedComponents } from "./graph.ts";
import {
  type Changeset,
  isAbandoned,
  isTerminal,
  type Plan,
  type PlanEdge,
  type Row,
  type Snapshot,
} from "./model.ts";
import { describeTarget, moveRows } from "./move.ts";
import { projectedOpen } from "./plan.ts";
import {
  effectivePlan,
  PLACED_EDGE_NOTE,
  provisionalRows,
  touchesPlaced,
} from "./placement.ts";
import { derivePriorities } from "./priority.ts";
import { DEFAULT_SCOPE, type PlanEpicScope } from "./settings.ts";
import {
  liveRenderHash,
  readStamp,
  renderPlan,
  spliceSection,
} from "./render.ts";

export interface LiveEdge {
  from: string;
  to: string;
  fromCanceled: boolean;
}

/** Every live `blocks` relation, with which side (if any) is canceled: the source of truth `computeChangeset` and `initPlan` both diff against. */
export function liveEdges(snap: Snapshot): LiveEdge[] {
  const byKey = new Map<string, LiveEdge>();
  const canceled = (id: string, fallback: boolean) => {
    const c = snap.children.find((x) => x.identifier === id);
    return c ? isAbandoned(c.state) : fallback;
  };
  for (const c of snap.children) {
    for (const r of c.relations)
      if (r.type === "blocks")
        byKey.set(`${c.identifier}>${r.other.identifier}`, {
          from: c.identifier,
          to: r.other.identifier,
          fromCanceled: isAbandoned(c.state),
        });
    for (const r of c.inverseRelations)
      if (r.type === "blocks")
        byKey.set(`${r.other.identifier}>${c.identifier}`, {
          from: r.other.identifier,
          to: c.identifier,
          fromCanceled: canceled(
            r.other.identifier,
            isAbandoned(r.other.state),
          ),
        });
  }
  return [...byKey.values()];
}

const edgeKey = (e: { from: string; to: string }) => `${e.from}>${e.to}`;

/** The rows that close the children the plan closes; they shape everything downstream. */
function closureRows(snap: Snapshot, plan: Plan): Row[] {
  const rows: Row[] = [];
  for (const c of plan.closures) {
    const child = snap.children.find((x) => x.identifier === c.issue);
    if (!child || isTerminal(child.state)) continue;
    rows.push({
      key: `close:${c.issue}:${c.as}${c.duplicateOf ? `:${c.duplicateOf}` : ""}`,
      needsApproval: true,
      op: {
        op: "close",
        issue: c.issue,
        as: c.as,
        ...(c.duplicateOf ? { duplicateOf: c.duplicateOf } : {}),
        reason: c.reason,
      },
    });
  }
  return rows;
}

type EdgeRow = {
  key: string;
  op: Extract<Row["op"], { op: "removeRelation" | "addBlocks" }>;
};

/** The live blockers and the planned ones, and which of each needs approval. */
interface EdgeDiff {
  live: LiveEdge[];
  planned: Map<string, PlanEdge>;
  edgeRows: EdgeRow[];
  removalNeedsApproval: Map<string, boolean>;
  addNeedsApproval: Map<string, boolean>;
  /** Additions that wait for approval only because they complete a cycle with a pending removal. */
  escalated: Set<string>;
}

function diffEdges(snap: Snapshot, plan: Plan): EdgeDiff {
  // A child the plan moves out is no longer the plan's: the relations it
  // keeps with issues outside the epic are the move's business, not removals.
  const leaving = new Set((plan.moves ?? []).map((m) => m.issue));
  const openNow = new Set(
    snap.children
      .filter((c) => !isTerminal(c.state) && !leaving.has(c.identifier))
      .map((c) => c.identifier),
  );
  const touchesOpen = (e: { from: string; to: string }) =>
    openNow.has(e.from) || openNow.has(e.to);
  const canceledChildren = new Set(
    snap.children.filter((c) => isAbandoned(c.state)).map((c) => c.identifier),
  );
  // Keep canceled-child sources in scope even when their target is outside
  // the epic: they are stale blockers, not historical completed-work edges.
  const live = liveEdges(snap).filter(
    (e) => touchesOpen(e) || (e.fromCanceled && canceledChildren.has(e.from)),
  );
  // Only dependency edges are native `blocks` relations (ADR-0015): a
  // conflict edge has no native form and stays in plan.json and the block, so
  // a live relation over a pair the plan holds as a conflict is a relation
  // the plan does not hold, like any other blocker it dropped.
  const planned = new Map(
    plan.edges
      .filter(touchesOpen)
      .filter((e) => e.kind === "dependency")
      .map((e) => [edgeKey(e), e]),
  );
  const conflictKeys = new Set(
    plan.edges.filter((e) => e.kind === "conflict").map(edgeKey),
  );
  const liveKeys = new Set(live.map(edgeKey));
  const edgeRows: EdgeRow[] = [];
  const removalNeedsApproval = new Map<string, boolean>();
  for (const e of live) {
    const k = edgeKey(e);
    if (planned.has(k)) continue;
    removalNeedsApproval.set(k, !e.fromCanceled);
    edgeRows.push({
      key: `edge-:${k}`,
      op: {
        op: "removeRelation",
        from: e.from,
        to: e.to,
        reason: e.fromCanceled
          ? `${e.from} is canceled — a stale blocker`
          : conflictKeys.has(k)
            ? "the plan holds this pair as a conflict, which has no native relation"
            : "not in the plan",
      },
    });
  }
  const addNeedsApproval = new Map<string, boolean>();
  for (const [k, e] of [...planned.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (liveKeys.has(k)) continue;
    // An edge for a child added after planning is a judgment a person confirms.
    addNeedsApproval.set(k, touchesPlaced(plan, e));
    edgeRows.push({
      key: `edge+:${k}`,
      op: {
        op: "addBlocks",
        from: e.from,
        to: e.to,
        reason: `${e.kind}: ${e.reason}${touchesPlaced(plan, e) ? ` — ${PLACED_EDGE_NOTE}` : ""}`,
      },
    });
  }
  return {
    live,
    planned,
    edgeRows,
    removalNeedsApproval,
    addNeedsApproval,
    escalated: new Set(),
  };
}

/**
 * A live edge whose removal needs approval stays wired in the tracker until that
 * approval lands. If an addition this run would otherwise apply on its own
 * completes a cycle through edges still wired that way, applying it alone
 * is not safe — the tracker (and this skill's own graph reasoning) would see a
 * real cycle for as long as the removal stays pending. Escalate every
 * addition on such a cycle to the same approval, to a fixed point.
 *
 * This uses strongly-connected components, not a single findCycle() call
 * re-run in a loop: findCycle returns exactly ONE cycle, and if that
 * particular cycle happens to consist solely of pre-existing live edges
 * (nothing this run can escalate), the single-cycle version broke out of
 * the whole loop right there — even when a DIFFERENT, unrelated cycle
 * elsewhere in the graph (a different component, or a different cycle
 * through shared nodes) contains an unescalated addition that genuinely
 * needs escalating. An SCC decomposition sees every cycle in one pass: any
 * edge between two nodes in the same nontrivial component lies on SOME
 * cycle in that component, escalated or not.
 */
function escalateCycles(diff: EdgeDiff): void {
  while (escalateOnce(diff));
}

/** The edges that stay wired in the tracker until their approval lands, plus the additions that apply on their own. */
function standingEdges(diff: EdgeDiff): { from: string; to: string }[] {
  const { live, planned, removalNeedsApproval, addNeedsApproval } = diff;
  const graphNow: { from: string; to: string }[] = [];
  for (const e of live)
    if (removalNeedsApproval.get(edgeKey(e)) !== false)
      graphNow.push({ from: e.from, to: e.to });
  for (const [k, needs] of addNeedsApproval)
    if (!needs) {
      const e = planned.get(k) as PlanEdge;
      graphNow.push({ from: e.from, to: e.to });
    }
  return graphNow;
}

/** Escalate every unescalated addition on a cycle; whether any was. */
function escalateOnce(diff: EdgeDiff): boolean {
  const { planned, addNeedsApproval } = diff;
  const graphNow = standingEdges(diff);
  const nodes = [...new Set(graphNow.flatMap((e) => [e.from, e.to]))];
  const compOf = new Map<string, number>();
  stronglyConnectedComponents(nodes, graphNow).forEach((comp, ci) => {
    if (comp.length > 1) for (const n of comp) compOf.set(n, ci);
  });
  let escalated = false;
  for (const [k, needs] of addNeedsApproval) {
    if (needs) continue;
    const e = planned.get(k) as PlanEdge;
    const comp = compOf.get(e.from);
    if (comp !== undefined && comp === compOf.get(e.to)) {
      addNeedsApproval.set(k, true);
      diff.escalated.add(k);
      escalated = true;
    }
  }
  return escalated;
}

function edgeChangeRows(snap: Snapshot, plan: Plan): Row[] {
  const diff = diffEdges(snap, plan);
  escalateCycles(diff);
  return diff.edgeRows.map((r): Row => {
    const k = edgeKey(r.op);
    const needsApproval =
      r.op.op === "removeRelation"
        ? (diff.removalNeedsApproval.get(k) as boolean)
        : (diff.addNeedsApproval.get(k) as boolean);
    return {
      key: r.key,
      needsApproval,
      op:
        r.op.op === "addBlocks" && diff.escalated.has(k)
          ? {
              ...r.op,
              reason: `${r.op.reason} — completes a cycle with a blocker still awaiting approval; escalated together`,
            }
          : r.op,
    };
  });
}

/** Priorities: the rule, over the children still open after closures. */
function priorityRows(snap: Snapshot, plan: Plan): Row[] {
  const rows: Row[] = [];
  const epicPriority = plan.epicPriority ?? snap.epic.priority;
  if (
    plan.epicPriority !== undefined &&
    plan.epicPriority !== snap.epic.priority
  ) {
    rows.push({
      key: `prio:${snap.epic.identifier}:${snap.epic.priority}>${plan.epicPriority}`,
      needsApproval: true,
      op: {
        op: "setPriority",
        issue: snap.epic.identifier,
        from: snap.epic.priority,
        to: plan.epicPriority,
        reason: "epic priority (plan.epicPriority)",
      },
    });
  }
  const open = projectedOpen(snap, plan);
  const byId = new Map(snap.children.map((c) => [c.identifier, c]));
  const derived = derivePriorities({
    epicPriority,
    nodes: open,
    edges: plan.edges,
    weight: (n) => pointsOf(byId.get(n)?.size ?? null),
    overrides: plan.priorityOverrides,
  });
  for (const n of open) {
    const cur = byId.get(n)?.priority ?? 0;
    const d = derived.get(n);
    if (!d || d.priority === cur) continue;
    rows.push({
      key: `prio:${n}:${cur}>${d.priority}`,
      needsApproval: true,
      op: {
        op: "setPriority",
        issue: n,
        from: cur,
        to: d.priority,
        reason: d.reason,
      },
    });
  }
  return rows;
}

/** Why replacing the existing section (or adding one) reads as it does. */
function renderReason(
  replaced: "stamped" | "legacy" | "absent",
  untrustedExisting: boolean,
): string {
  if (replaced === "legacy")
    return "replaces a plan section /plan-epic did not write (shown below)";
  if (untrustedExisting)
    return "the existing plan stamp or body cannot be verified (shown below) — replacing it needs approval";
  return replaced === "absent"
    ? "adds the plan section"
    : "re-renders the plan section";
}

/**
 * Whether the epic's own section is this very render: a trusted v2 stamp
 * (the live body hashes to what the stamp claims) with the same render and
 * structure hashes.
 */
function isCurrentRender(
  oldStamp: ReturnType<typeof readStamp>,
  newStamp: ReturnType<typeof readStamp>,
  stampTrustworthy: boolean,
): boolean {
  return (
    stampTrustworthy &&
    oldStamp?.version === 2 &&
    oldStamp.render === newStamp?.render &&
    oldStamp.structure === newStamp?.structure
  );
}

/** The rendered section last: a row only when it differs from what the epic carries. */
function renderRow(
  snap: Snapshot,
  plan: Plan,
  plannedAtMs: number | undefined,
): Row[] {
  let section = renderPlan(snap, plan, plannedAtMs);
  let newStamp = readStamp(section);
  const oldStamp = readStamp(snap.epic.description);
  // `oldStamp.render` is a CLAIM about the live body, not a measurement of
  // it — nothing before this line ever re-hashed the actual text sitting
  // between the heading and the stamp to confirm the claim still holds. A
  // human who edits the body while leaving the stamp line untouched (same
  // numbers) would otherwise pass `oldStamp.render === newStamp?.render`
  // trivially whenever plan.json itself didn't change, and the edit would be
  // silently treated as current forever. `liveRenderHash` recomputes the
  // hash from the description exactly as it is now; a mismatch means the
  // stamp's claim is stale even though its own bytes are unchanged.
  const liveHash = liveRenderHash(snap.epic.description);
  const stampTrustworthy = oldStamp !== null && liveHash === oldStamp.render;
  // A structure-only change (including the structure-hash vocabulary itself)
  // updates the stamp without pretending the plan content was newly authored.
  if (
    stampTrustworthy &&
    oldStamp?.version === 2 &&
    oldStamp.planned &&
    oldStamp.render === newStamp?.render &&
    oldStamp.structure !== newStamp?.structure
  ) {
    section = renderPlan(snap, plan, parseMs(oldStamp.planned));
    newStamp = readStamp(section);
  }
  if (isCurrentRender(oldStamp, newStamp, stampTrustworthy)) return [];
  const splice = spliceSection(snap.epic.description, section);
  // A stamp-shaped line does not establish authorship or integrity. A v2
  // line can match spliceSection's broad pattern while readStamp rejects it
  // (for example, missing planned=). Require approval for every existing
  // section whose stamp cannot be verified against its live body. A trusted
  // v1 section remains a mechanical one-time upgrade.
  const untrustedExisting = splice.replaced !== "absent" && !stampTrustworthy;
  const needsApproval = splice.replaced === "legacy" || untrustedExisting;
  return [
    {
      key: `render:${newStamp?.render}`,
      needsApproval,
      op: {
        op: "renderPlan",
        markdown: section,
        reason: renderReason(splice.replaced, untrustedExisting),
        ...(needsApproval ? { replaced: splice.removed.trim() } : {}),
      },
    },
  ];
}

/** What `computeChangeset` is asked besides the snapshot and the plan. */
export interface ChangesetOptions {
  /** `plan_epic.scope`; the defaults when absent. */
  scope?: PlanEpicScope;
  /**
   * Compute the section a provisional render writes: the plan with the rows
   * still awaiting approval left out, and each child they touch held as a
   * human gate. Only when every row awaiting approval is a placement or a
   * move (`provisionalRows`); otherwise the full section, which nothing
   * writes before the approval.
   */
  provisional?: boolean;
}

/** The rows that change the tracker, before the section is rendered from what they leave. */
function changeRows(snap: Snapshot, plan: Plan, scope: PlanEpicScope): Row[] {
  return [
    ...closureRows(snap, plan),
    ...moveRows(snap, plan, scope),
    ...edgeChangeRows(snap, plan),
    ...priorityRows(snap, plan),
  ];
}

export function computeChangeset(
  snap: Snapshot,
  plan: Plan,
  plannedAtMs?: number,
  options: ChangesetOptions = {},
): Changeset {
  const rows = changeRows(snap, plan, options.scope ?? DEFAULT_SCOPE);
  const pending = options.provisional ? provisionalRows(rows, plan) : null;
  const shown = effectivePlan(snap, plan, pending ?? []);
  return {
    epic: snap.epic.identifier,
    rows: [...rows, ...renderRow(snap, shown, plannedAtMs)],
  };
}

/** The changeset a plan makes, its digest, and what a run of it writes: apply and the parked decision both read it here, so they cannot disagree about the digest or about whether the section is written provisionally. */
export interface PlannedRun {
  /** Every row, the section in its full form: what `propose` shows and the digest hashes. */
  cs: Changeset;
  digest: string;
  gated: Row[];
  /** Only placements and moves wait (and the section itself needs no approval), so a run without the approval writes the section without them. */
  provisional: boolean;
  /** The rows a run writes: `cs`, or `cs` with the provisional section. */
  run: Changeset;
}

export function plannedRun(
  snap: Snapshot,
  plan: Plan,
  scope: PlanEpicScope,
  plannedAtMs: number | undefined,
  approved: boolean,
): PlannedRun {
  const cs = computeChangeset(snap, plan, plannedAtMs, { scope });
  const provisional = !approved && provisionalRows(cs.rows, plan) !== null;
  return {
    cs,
    digest: digest(cs),
    gated: cs.rows.filter((r) => r.needsApproval),
    provisional,
    run: provisional
      ? computeChangeset(snap, plan, plannedAtMs, { scope, provisional: true })
      : cs,
  };
}

/**
 * Binds an approval to the exact approval rows shown — the full row, not
 * just its `key`. A closure's reason, a priority override's reason, and the
 * legacy text a rendered section replaces are all shown in the approval
 * table (`formatChangeset`) but are not part of any row's `key`; hashing
 * `key` alone would let one of those drift between propose and apply while
 * an old approval still matched.
 */
export function digest(cs: Changeset): string {
  const rows = cs.rows
    .filter((r) => r.needsApproval)
    .map((r) => ({
      key: r.key,
      op:
        r.op.op === "renderPlan"
          ? {
              ...r.op,
              // The timestamp is assigned when the render is written. A
              // proposal at 10:59 and apply at 11:00 approve the same plan.
              markdown: r.op.markdown
                .replace(
                  /^Planned \d{4}-\d\d-\d\d by \/plan-epic$/m,
                  "Planned <date> by /plan-epic",
                )
                .replace(
                  /^(`plan-epic:v2 )planned=\d{4}-\d\d-\d\dT\d\d:\d\dZ (structure=[0-9a-f]{12} render=[0-9a-f]{12}`)$/m,
                  "$1planned=<minute> $2",
                ),
            }
          : r.op,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
  return createHash("sha256")
    .update(JSON.stringify(rows))
    .digest("hex")
    .slice(0, 10);
}

/** One row in a sentence, as the approval table and a parked decision show it. */
export function describeRow(r: Row, epic: string): string {
  const o = r.op;
  switch (o.op) {
    case "addBlocks":
      return `wire ${o.from} blocks ${o.to} — ${o.reason}`;
    case "removeRelation":
      return `remove ${o.from} blocks ${o.to} — ${o.reason}`;
    case "setPriority":
      return `priority ${o.issue}: ${o.from} → ${o.to} — ${o.reason}`;
    case "close":
      return `close ${o.issue} as ${o.as}${o.duplicateOf ? ` of ${o.duplicateOf}` : ""} — ${o.reason}`;
    case "move":
      return `move ${o.issue} out of ${epic} to ${describeTarget(o.to)} (${o.sign}: ${o.reason}) — until approved it is held as a human gate; the record is a comment on ${epic}, and ${o.issue} stays related to it`;
    case "renderPlan":
      return `plan section — ${o.reason.split("\n")[0]}`;
    default: {
      const never: never = o;
      return String(never);
    }
  }
}

export function formatChangeset(
  cs: Changeset,
  report: readonly string[] = [],
): string {
  const auto = cs.rows.filter((r) => !r.needsApproval);
  const gated = cs.rows.filter((r) => r.needsApproval);
  const describe = (r: Row): string => describeRow(r, cs.epic);
  const out: string[] = [`## /jig:plan-epic changeset — ${cs.epic}`, ""];
  if (cs.rows.length === 0)
    return `${out.join("\n")}Nothing to change — the epic matches its plan.\n${report.length > 0 ? `\n${report.join("\n")}\n` : ""}`;
  out.push(`### Applies on its own (${auto.length})`, "");
  if (auto.length === 0) out.push("- none");
  for (const r of auto) out.push(`- ${describe(r)}`);
  out.push("", `### Needs approval (${gated.length})`, "");
  if (gated.length === 0) out.push("- none");
  else {
    out.push("| # | Change |", "|---|---|");
    for (const [i, r] of gated.entries())
      out.push(
        `| ${i + 1} | ${describe(r).replace(/\\/g, "\\\\").replace(/\|/g, "\\|")} |`,
      );
    out.push(
      "",
      `Approve all with \`--approve ${digest(cs)}\`; to decline a row, amend plan.json and propose again.`,
    );
  }
  if (report.length > 0) out.push("", ...report);
  const render = cs.rows.find((r) => r.op.op === "renderPlan");
  if (render?.op.op === "renderPlan") {
    if (render.op.replaced !== undefined)
      out.push(
        "",
        "#### Plan section being replaced",
        "",
        "````markdown",
        render.op.replaced,
        "````",
      );
    out.push(
      "",
      "#### Plan section to be written",
      "",
      "````markdown",
      render.op.markdown,
      "````",
    );
  }
  return `${out.join("\n")}\n`;
}
