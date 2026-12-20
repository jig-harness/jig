/**
 * An epic that was planned and rendered once (ENG-2 and ENG-3, no edge), so a
 * test can add a child to it and plan again: the starting point of the
 * suites for children added after planning, scope moves and the parked
 * decision.
 */
import { applyPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import type {
  Plan,
  Snapshot,
} from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { initPlan } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { ctx, now } from "./apply-fixtures.ts";
import { plan } from "./fixtures.ts";
import { MemoryTracker, type MemIssue, memoryIssue } from "./memory-tracker.ts";

export const basePlan = plan({
  intent: "ENG-2 and ENG-3 in parallel",
  lanes: [{ name: "core", issues: ["ENG-2", "ENG-3"] }],
});

/** The epic ENG-1 with two children whose priorities already follow the rule. */
export function epicOfTwo(): MemoryTracker {
  const t = new MemoryTracker([
    memoryIssue("ENG-1", {
      isEpic: true,
      labels: ["epic"],
      priority: 2,
      type: "Feature",
      description: "## Outcome\n\n- ship it",
    }),
    memoryIssue("ENG-2", { parent: "ENG-1", size: "large", priority: 2 }),
    memoryIssue("ENG-3", { parent: "ENG-1", priority: 3 }),
  ]);
  // A tracker that saves Markdown rewrites its bullets.
  t.rewriteMarkdown = (text) => text.replace(/^- /gm, "* ");
  return t;
}

/** The same epic with its plan rendered: nothing awaits approval. */
export async function plannedEpic(): Promise<MemoryTracker> {
  const t = epicOfTwo();
  await applyPlan(t, "ENG-1", basePlan, null, ctx, now);
  t.writes.length = 0;
  t.reads.length = 0;
  return t;
}

/** Add an open child of ENG-1 (priority 3, small, not started unless the test says otherwise). */
export function addChild(
  t: MemoryTracker,
  key: string,
  over: Partial<MemIssue> = {},
): void {
  t.add(memoryIssue(key, { parent: "ENG-1", ...over }));
}

/** Read the epic again and start the next plan from what the section recorded. */
export async function replan(
  t: MemoryTracker,
  edit: (p: Plan) => void = () => undefined,
): Promise<{ snap: Snapshot; plan: Plan }> {
  const snap = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
  const next = initPlan(snap);
  edit(next);
  return { snap, plan: next };
}
