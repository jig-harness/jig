/**
 * What `propose` and `apply` tell a person besides the rows: the children
 * added after planning (so one can be given an edge) and the not-started
 * children that carry a sign the epic's scope may not need them.
 */

import type { Plan, Snapshot } from "./model.ts";
import { formatPlaced, type PlacedReport, placedReport } from "./placement.ts";
import { projectedOpen } from "./plan.ts";
import { type ScopeCandidate, scopeCandidates } from "./scope.ts";
import type { PlanEpicScope } from "./settings.ts";

export interface PlanReport {
  placed: PlacedReport[];
  scopeCandidates: ScopeCandidate[];
  /** Moves of an issue that is no longer a child of the epic: it has left already, or the key is mistyped. */
  movesWithoutRow: string[];
}

export function planReport(
  snap: Snapshot,
  plan: Plan,
  scope: PlanEpicScope,
): PlanReport {
  const children = new Set(snap.children.map((c) => c.identifier));
  return {
    placed: placedReport(snap, plan),
    scopeCandidates: scopeCandidates(snap, scope, {
      epicPriority: plan.epicPriority ?? snap.epic.priority,
      open: projectedOpen(snap, plan),
      edges: plan.edges,
      overrides: plan.priorityOverrides,
    }),
    movesWithoutRow: (plan.moves ?? [])
      .map((m) => m.issue)
      .filter((issue) => !children.has(issue)),
  };
}

/** The report as Markdown lines; empty when there is nothing to say. */
export function formatReport(
  report: PlanReport,
  scope: PlanEpicScope,
): string[] {
  const lines = formatPlaced(report.placed);
  if (report.scopeCandidates.length > 0) {
    lines.push("### Scope candidates", "");
    for (const c of report.scopeCandidates)
      lines.push(`- ${c.issue}: ${c.evidence.join("; ")}`);
    lines.push(
      "",
      scope.candidates === "report"
        ? "plan_epic.scope.candidates is report: these are reported only, and no move is proposed."
        : "If the epic's goal and acceptance criteria are met without a child, a `moves` entry in plan.json proposes moving it to a follow-up epic, which a person approves.",
      "",
    );
  }
  if (report.movesWithoutRow.length > 0)
    lines.push(
      `Moves with no row: ${report.movesWithoutRow.join(", ")} (no longer a child of the epic: already moved, or a mistyped key).`,
      "",
    );
  return lines;
}
