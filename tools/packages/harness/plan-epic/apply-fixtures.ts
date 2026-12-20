/**
 * The epic the apply suites run against: ENG-1 with children ENG-2 (large),
 * ENG-3 and ENG-4, an open issue ENG-8 and a canceled one ENG-9 outside it,
 * a stale blocker (ENG-9 blocks ENG-3) and a live one the plan reverses
 * (ENG-3 blocks ENG-2).
 */
import type { ReadContext } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { plan } from "./fixtures.ts";
import { SETTINGS } from "./fixtures.ts";
import { MemoryTracker, memoryIssue, memoryState } from "./memory-tracker.ts";
import { parseMs } from "../../../../plugin/shared/time.ts";

export const ctx: ReadContext = { settings: SETTINGS };
export const now = () => parseMs("2026-09-26T00:00:00Z");

export function epicTracker(): MemoryTracker {
  const t = new MemoryTracker([
    memoryIssue("ENG-1", {
      isEpic: true,
      priority: 2,
      labels: ["epic"],
      description: "## Outcome\n\n- ship it",
    }),
    memoryIssue("ENG-2", { parent: "ENG-1", size: "large" }),
    memoryIssue("ENG-3", { parent: "ENG-1" }),
    memoryIssue("ENG-4", { parent: "ENG-1" }),
    memoryIssue("ENG-8"),
    memoryIssue("ENG-9", { state: memoryState("canceled") }),
  ]);
  t.block("ENG-9", "ENG-3");
  t.block("ENG-3", "ENG-2");
  // A tracker that saves Markdown rewrites its bullets.
  t.rewriteMarkdown = (text) => text.replace(/^- /gm, "* ");
  return t;
}

/** ENG-2 before ENG-3 (reversing the live blocker), ENG-4 closed as a duplicate of ENG-2. */
export const thePlan = plan({
  edges: [
    {
      from: "ENG-2",
      to: "ENG-3",
      kind: "dependency",
      reason: "needs the API",
    },
  ],
  lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3"] }],
  closures: [
    {
      issue: "ENG-4",
      as: "duplicate",
      duplicateOf: "ENG-2",
      reason: "same scope",
    },
  ],
});

export const descriptionOf = (t: MemoryTracker, key = "ENG-1") =>
  t.issue(key).description;
