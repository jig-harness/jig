/**
 * A conflict edge has no native form: it is never written as a `blocks`
 * relation, it still appears in the rendered section, and a later run
 * recovers it from that section.
 */
import { describe, expect, it } from "bun:test";
import { applyPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import { computeChangeset } from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import type { Plan } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { checkPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import { readStamp } from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { initPlan } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { ctx, descriptionOf, epicTracker, now } from "./apply-fixtures.ts";
import { plan } from "./fixtures.ts";

const conflictPlan = (): Plan =>
  plan({
    edges: [
      {
        from: "ENG-2",
        to: "ENG-3",
        kind: "conflict",
        reason: "both rewrite the schema; the larger change goes first",
      },
    ],
    lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
  });

describe("a conflict edge", () => {
  it("writes no relation, appears in the section, and is recovered by the next run", async () => {
    const t = epicTracker();
    t.blocks = [];
    const p = conflictPlan();
    // The priority rows wait for the approval; the section goes with them.
    const first = await applyPlan(t, "ENG-1", p, null, ctx, now);
    expect(first.applied).toEqual([]);
    const result = await applyPlan(t, "ENG-1", p, first.digest, ctx, now);
    expect(result.residue).toEqual([]);
    expect(t.writes.some((w) => w.startsWith("relate"))).toBe(false);
    expect(t.blocks).toEqual([]);
    expect(result.applied.map((r) => r.key.split(":")[0])).toContain("render");

    const section = descriptionOf(t);
    expect(section).toContain("ENG-2 (conflict)");
    expect(section).toContain("both rewrite the schema");

    // Nothing is left to write, and the plan reads as current: the stamp's
    // structure holds only the relations the tracker has.
    const snap = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    expect(readStamp(section)?.structure).toBeDefined();
    expect(lint(snap, { nowMs: now() }).map((f) => f.code)).not.toContain(
      "plan-stale",
    );
    expect(computeChangeset(snap, p).rows).toEqual([]);

    // The conflict comes back from the section alone, with no relation and
    // no conflict surface recorded.
    const recovered = initPlan(snap);
    expect(recovered.edges).toEqual([
      {
        from: "ENG-2",
        to: "ENG-3",
        kind: "conflict",
        reason: "both rewrite the schema; the larger change goes first",
      },
    ]);
    expect(checkPlan(snap, { ...recovered, intent: p.intent })).toEqual([]);
  });

  it("makes a live relation over the same pair an approval row to remove, never the plan's own wiring", async () => {
    const t = epicTracker();
    t.blocks = [["ENG-2", "ENG-3"]];
    const snap = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    const rows = computeChangeset(snap, conflictPlan()).rows;
    const removal = rows.find((r) => r.key === "edge-:ENG-2>ENG-3");
    expect(removal?.needsApproval).toBe(true);
    expect(removal?.op).toMatchObject({
      reason:
        "the plan holds this pair as a conflict, which has no native relation",
    });
    expect(rows.some((r) => r.op.op === "addBlocks")).toBe(false);

    const first = await applyPlan(t, "ENG-1", conflictPlan(), null, ctx, now);
    expect(t.blocks).toEqual([["ENG-2", "ENG-3"]]);
    expect(first.pendingApproval.map((r) => r.key)).toContain(
      "edge-:ENG-2>ENG-3",
    );
    await applyPlan(t, "ENG-1", conflictPlan(), first.digest, ctx, now);
    expect(t.blocks).toEqual([]);
    expect(descriptionOf(t)).toContain("ENG-2 (conflict)");
  });
});
