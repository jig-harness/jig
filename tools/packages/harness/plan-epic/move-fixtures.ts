/** Builders for the suites about moving a child out of an epic: the planned epic where ENG-3 waits on outside work, and the plan that moves it. */
import type {
  MoveSign,
  MoveTarget,
  Plan,
} from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import {
  DEFAULT_SCOPE,
  type PlanEpicScope,
} from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import type { StartEvidence } from "../../../../packages/harness/src/skills/plan-epic/lib/start-evidence.ts";
import {
  fetchSnapshot,
  type ReadContext,
} from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { ctx, now } from "./apply-fixtures.ts";
import { plan } from "./fixtures.ts";
import { type MemoryTracker, memoryIssue } from "./memory-tracker.ts";
import { basePlan, plannedEpic } from "./placement-fixtures.ts";

export const NEW_EPIC: MoveTarget = {
  newEpic: { title: "Follow-up: outside work" },
};
const unstarted: StartEvidence = async () => null;
export const withEvidence = (
  scope: PlanEpicScope = DEFAULT_SCOPE,
  startEvidence: StartEvidence = unstarted,
): ReadContext => ({ ...ctx, scope, startEvidence });

/** The planned epic, where ENG-3 waits on ENG-77 outside it. */
export async function waiting(): Promise<MemoryTracker> {
  const t = await plannedEpic();
  t.add(memoryIssue("ENG-77"));
  t.block("ENG-77", "ENG-3");
  return t;
}

/** A plan that moves ENG-3 and plans only ENG-2. */
export function movePlan(
  to: MoveTarget = NEW_EPIC,
  over: Partial<Plan> = {},
  sign: MoveSign = "outside-work",
): Plan {
  return plan({
    ...basePlan,
    lanes: [{ name: "core", issues: ["ENG-2"] }],
    moves: [
      {
        issue: "ENG-3",
        sign,
        reason: "waits on ENG-77, which nobody has scheduled",
        to,
      },
    ],
    ...over,
  });
}

export const read = (t: MemoryTracker) =>
  fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });

/** The follow-up epics the tracker holds (issues filed in the run, labelled epic). */
export const followUps = (t: MemoryTracker) =>
  [...t.issues.values()].filter(
    (i) => i.identifier !== "ENG-1" && i.isEpic && i.parent === null,
  );

/** The records of moves on the epic (the comments naming a child, not the ones that name a follow-up epic). */
export const records = (t: MemoryTracker) =>
  t.commentsOn("ENG-1").filter((c) => c.includes('plan-epic:move {"issue"'));

export const has = (t: MemoryTracker, a: string, b: string) =>
  t.related.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
