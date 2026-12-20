/**
 * The whole loop over the in-memory tracker, on an epic big enough to carry
 * a dozen rows: snapshot → lint → init-plan → propose → apply → re-lint, then
 * the epic moves and the next run starts from what the section recorded.
 */
import { describe, expect, it } from "bun:test";
import { applyPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import {
  computeChangeset,
  digest,
} from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import type { Plan } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { checkPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import { PLACED_HOLD_REASON } from "../../../../packages/harness/src/skills/plan-epic/lib/placement.ts";
import { readStamp } from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { initPlan } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { ctx, now } from "./apply-fixtures.ts";
import {
  type MemoryTracker,
  MemoryTracker as Memory,
  memoryIssue,
  memoryState,
} from "./memory-tracker.ts";

/** An epic of ten children: a chain, a fan-in, a leftover duplicate and a finished one. */
function bigEpic(): MemoryTracker {
  const t = new Memory([
    memoryIssue("ENG-1", {
      isEpic: true,
      labels: ["epic"],
      priority: 2,
      description: "## Outcome\n\n- one plan for all of it",
    }),
  ]);
  const kid = (n: number, over = {}) =>
    t.add(memoryIssue(`ENG-${n}`, { parent: "ENG-1", ...over }));
  kid(10, { size: "xl" });
  kid(11, { size: "large" });
  kid(12, { size: "medium" });
  kid(13, { size: "small" });
  kid(14, { size: "xs" });
  kid(15, { size: "small", labels: ["hitl"] });
  kid(16, { size: null });
  kid(17, { size: "small" });
  kid(18, { state: memoryState("done") });
  kid(19, { size: "small" });
  t.add(memoryIssue("ENG-80", { priority: 2 }));
  // Stale: a canceled child blocks a live one; live: one the plan keeps.
  t.issue("ENG-17").state = memoryState("canceled");
  t.block("ENG-17", "ENG-80");
  t.block("ENG-10", "ENG-11");
  return t;
}

const bigPlan = (): Plan => ({
  epic: "ENG-1",
  intent: "Foundation first, then the features, the review last",
  criticalPathRationale: "The foundation chain controls delivery",
  edges: [
    { from: "ENG-10", to: "ENG-11", kind: "dependency", reason: "existing" },
    {
      from: "ENG-11",
      to: "ENG-12",
      kind: "dependency",
      reason: "builds on it",
    },
    {
      from: "ENG-11",
      to: "ENG-13",
      kind: "dependency",
      reason: "builds on it",
    },
    {
      from: "ENG-12",
      to: "ENG-14",
      kind: "conflict",
      reason: "same schema; smaller change first",
    },
    {
      from: "ENG-80",
      to: "ENG-15",
      kind: "dependency",
      reason: "outside contract",
    },
  ],
  lanes: [
    { name: "foundation", issues: ["ENG-10", "ENG-11"] },
    { name: "features", issues: ["ENG-12", "ENG-13", "ENG-14"] },
    { name: "review", issues: ["ENG-15", "ENG-16"] },
  ],
  closures: [
    {
      issue: "ENG-19",
      as: "duplicate",
      duplicateOf: "ENG-13",
      reason: "same scope",
    },
  ],
  priorityOverrides: [
    { issue: "ENG-16", priority: 4, reason: "waits on a customer date" },
  ],
  gates: [{ issue: "ENG-16", gate: "human", reason: "needs sign-off" }],
  batches: [{ issues: ["ENG-13", "ENG-14"], reason: "small, same area" }],
  notes: ["Nothing covers the acceptance docs"],
});

describe("a dozen-row epic, end to end", () => {
  it("snapshots, lints, proposes, applies in two steps and then lints clean", async () => {
    const t = bigEpic();
    const snap = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    const codes = lint(snap, { nowMs: now() }).map((f) => f.code);
    expect(codes).toContain("plan-missing");
    expect(codes).toContain("no-size");
    expect(codes).toContain("blocked-by-canceled");

    const skeleton = initPlan(snap);
    expect(skeleton.lanes[0]?.name).toStartWith("TODO");
    expect(skeleton.edges.map((e) => `${e.from}>${e.to}`)).toEqual([
      "ENG-10>ENG-11",
    ]);

    const p = bigPlan();
    expect(checkPlan(snap, p)).toEqual([]);
    const cs = computeChangeset(snap, p);
    const kinds = cs.rows.map((r) => r.key.split(":")[0]);
    // ENG-12>ENG-14 is a conflict: no relation is written for it.
    expect(kinds.filter((k) => k === "edge+")).toHaveLength(3);
    expect(cs.rows.length).toBeGreaterThanOrEqual(11);
    expect(cs.rows.some((r) => r.key === "edge-:ENG-17>ENG-80")).toBe(true);
    // Only the stale-blocker removal, the new blockers and a first render
    // apply on their own; closures and priorities wait.
    const own = cs.rows.filter((r) => !r.needsApproval).map((r) => r.key);
    expect(
      own.filter((k) => k.startsWith("close") || k.startsWith("prio")),
    ).toEqual([]);

    const first = await applyPlan(t, "ENG-1", p, null, ctx, now);
    expect(first.digest).toBe(digest(cs));
    expect(first.pendingApproval.length).toBeGreaterThan(0);
    expect(t.issue("ENG-1").description).not.toContain("Execution Plan");
    const second = await applyPlan(t, "ENG-1", p, first.digest, ctx, now);
    expect(second.residue).toEqual([]);

    expect([...t.blocks].sort()).toEqual([
      ["ENG-10", "ENG-11"],
      ["ENG-11", "ENG-12"],
      ["ENG-11", "ENG-13"],
      ["ENG-80", "ENG-15"],
    ] as Array<[string, string]>);
    expect(t.writes.filter((w) => w.startsWith("relate"))).not.toContain(
      "relate ENG-12 blocks ENG-14",
    );
    expect(t.issue("ENG-19").state).toEqual(memoryState("duplicate"));
    expect(t.duplicates).toEqual([["ENG-19", "ENG-13"]]);
    // The critical path takes the epic's priority, the rest sit one below,
    // the override stands, and a blocker is never less urgent than its block.
    const prio = (k: string) => t.issue(k).priority;
    expect([prio("ENG-10"), prio("ENG-11"), prio("ENG-12")]).toEqual([2, 2, 2]);
    expect(prio("ENG-13")).toBe(3);
    expect(prio("ENG-16")).toBe(4);
    expect(prio("ENG-80")).toBeLessThanOrEqual(prio("ENG-15"));

    const description = t.issue("ENG-1").description;
    expect(description).toContain("## Outcome");
    expect(description).toContain("### Steps");
    expect(description).toContain("ENG-16 — human: needs sign-off");
    expect(readStamp(description)?.version).toBe(2);

    // Idempotent: nothing left to write, and the plan reads as current.
    const writes = t.writes.length;
    const again = await applyPlan(t, "ENG-1", p, null, ctx, now);
    expect(again.applied).toEqual([]);
    expect(again.pendingApproval).toEqual([]);
    expect(t.writes.length).toBe(writes);
    const after = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    expect(lint(after, { nowMs: now() }).map((f) => f.code)).not.toContain(
      "plan-stale",
    );
    expect(lint(after, { nowMs: now() }).map((f) => f.code)).not.toContain(
      "plan-missing",
    );
  });

  it("starts the next run from what the section recorded, and finds a new child", async () => {
    const t = bigEpic();
    const p = bigPlan();
    const first = await applyPlan(t, "ENG-1", p, null, ctx, now);
    await applyPlan(t, "ENG-1", p, first.digest, ctx, now);

    t.add(memoryIssue("ENG-20", { parent: "ENG-1", size: "small" }));
    const snap = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    expect(lint(snap, { nowMs: now() }).map((f) => f.code)).toContain(
      "plan-stale",
    );
    const next = initPlan(snap);
    expect(next.intent).toBe(p.intent);
    // The recorded lanes come back in the order the step table lists them;
    // a new child nothing ties to a sibling stands in a lane of its own.
    expect(next.lanes.map((l) => l.name).sort()).toEqual([
      "ENG-20 — added after planning",
      "features",
      "foundation",
      "review",
    ]);
    expect(next.placed).toEqual([{ issue: "ENG-20", assessed: false }]);
    expect(next.edges.map((e) => `${e.from}>${e.to}`).sort()).toEqual(
      p.edges.map((e) => `${e.from}>${e.to}`).sort(),
    );
    expect(next.priorityOverrides).toEqual(p.priorityOverrides);
    expect(next.gates).toEqual(p.gates);
    expect(next.notes).toEqual(p.notes);
    expect(next.batches).toEqual(p.batches);
    // Nothing is left to fill in: the child is placed, with no edge.
    expect(checkPlan(snap, next)).toEqual([]);
    const cs = computeChangeset(snap, next);
    // The new child already sits where the rule puts it (one below the
    // epic): only the section is rendered again, with the child held as a
    // human gate until a session has assessed it.
    expect(cs.rows.map((r) => r.key.split(":")[0])).toEqual(["render"]);
    const render = cs.rows[0]?.op;
    expect(render?.op === "renderPlan" ? render.markdown : "").toContain(
      `ENG-20 — human: ${PLACED_HOLD_REASON}`,
    );

    // Assessed, the child is an ordinary step.
    next.placed = [{ issue: "ENG-20", assessed: true }];
    const assessed = computeChangeset(snap, next).rows[0]?.op;
    expect(
      assessed?.op === "renderPlan" ? assessed.markdown : "",
    ).not.toContain(PLACED_HOLD_REASON);
  });
});
