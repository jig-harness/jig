/**
 * The planner's side of the `execution-plan-v1` block: what its plan and the
 * tracker's relations say, in the shape the format module accepts. The format
 * itself (reader, writer and the check that the reader accepts what the
 * writer emits) is `shared/pickup/execution-plan.ts`, the one module
 * that holds both.
 */

import {
  type ExecutionPlan,
  writeExecutionPlan,
} from "../../../../../../plugin/shared/pickup/execution-plan.ts";
import { bands, restrict } from "./graph.ts";
import {
  carriesHumanLabel,
  mergeOnlyEdge,
  type Plan,
  type Snapshot,
} from "./model.ts";
import { projectedOpen } from "./plan.ts";

export function executionPlan(snap: Snapshot, plan: Plan): ExecutionPlan {
  const open = projectedOpen(snap, plan);
  return {
    epic: snap.epic.identifier,
    intent: plan.intent,
    steps: bands(open, restrict(open, plan.edges)).flatMap((band, level) =>
      band.map((issue) => ({
        issue,
        band: level + 1,
        lane: plan.lanes.find((l) => l.issues.includes(issue))?.name ?? "",
        gate:
          plan.gates?.some((g) => g.issue === issue) ||
          carriesHumanLabel(
            snap.children.find((c) => c.identifier === issue)?.labels ?? [],
            snap.settings.hitlLabel,
          )
            ? "human"
            : "agent",
      })),
    ),
    // Serialize the manual-operations provenance mergeOnlyEdge derived (an
    // in-epic predecessor's label included), so the reader's downgrade guard
    // covers every merge-only edge the producer emits.
    edges: plan.edges.map((e) =>
      mergeOnlyEdge(e, snap)
        ? { ...e, manualOpsPredecessor: true as const, completion: "merged" }
        : { ...e, completion: "done" },
    ),
    gates: plan.gates ?? [],
  };
}

/** The fenced block for the plan, in the block name the repository configures, checked by the reader. */
export function renderPlanBlock(plan: ExecutionPlan, block: string): string {
  return writeExecutionPlan(plan, block);
}
