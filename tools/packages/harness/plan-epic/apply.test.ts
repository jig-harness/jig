/**
 * `applyPlan` end to end against the in-memory tracker: what applies without
 * approval, what waits for it, convergence and idempotency, and the order,
 * shape and audit of the writes.
 */
import { describe, expect, it } from "bun:test";
import {
  applyPlan,
  DriftError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import { PlanError } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import {
  ctx,
  descriptionOf,
  epicTracker,
  now,
  thePlan,
} from "./apply-fixtures.ts";
import { plan } from "./fixtures.ts";
import { memoryState } from "./memory-tracker.ts";

describe("applyPlan without approval", () => {
  it("applies only the rows that apply on their own and holds the plan section", async () => {
    const t = epicTracker();
    const r = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    // ENG-2 before ENG-3 reverses the still-live ENG-3 blocks ENG-2, whose
    // removal needs approval (ENG-3 is not canceled): applying the addition
    // alone would wire both directions at once, so it waits with it.
    expect(r.applied.map((x) => x.key)).toEqual(["edge-:ENG-9>ENG-3"]);
    expect(r.pendingApproval.map((x) => x.key)).toContain("edge+:ENG-2>ENG-3");
    expect(r.residue).toEqual([]);
    expect(descriptionOf(t)).not.toContain("Execution Plan");
    expect(t.writes.filter((w) => w.startsWith("unrelate"))).toEqual([
      "unrelate ENG-9 blocks ENG-3",
    ]);
  });

  it("removes a canceled child's blocker whose target is outside the epic", async () => {
    const t = epicTracker();
    t.issue("ENG-4").state = memoryState("canceled");
    t.block("ENG-4", "ENG-8");
    const noClosure = plan({
      edges: [
        { from: "ENG-3", to: "ENG-2", kind: "dependency", reason: "existing" },
      ],
      lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3"] }],
    });
    const before = await fetchSnapshot(t, "ENG-1", ctx);
    expect(
      lint(before).some(
        (f) => f.code === "blocked-by-canceled" && f.issue === "ENG-4",
      ),
    ).toBe(true);
    const result = await applyPlan(t, "ENG-1", noClosure, null, ctx, now);
    expect(result.applied.map((row) => row.key)).toContain("edge-:ENG-4>ENG-8");
    expect(t.blocks).not.toContainEqual(["ENG-4", "ENG-8"]);
    expect(result.residue).toEqual([]);
  });

  it("refuses a plan for another epic, naming the problem, before any write", async () => {
    const t = epicTracker();
    await expect(
      applyPlan(t, "ENG-1", plan({ epic: "ENG-5" }), null, ctx, now),
    ).rejects.toBeInstanceOf(PlanError);
    expect(t.writes).toEqual([]);
  });
});

describe("applyPlan with the approval digest", () => {
  it("refuses a stale digest without writing anything", async () => {
    const t = epicTracker();
    await expect(
      applyPlan(t, "ENG-1", thePlan, "deadbeef00", ctx, now),
    ).rejects.toBeInstanceOf(DriftError);
    expect(t.writes).toEqual([]);
  });

  it("converges, and a further apply is a no-op that writes nothing", async () => {
    const t = epicTracker();
    const first = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    const second = await applyPlan(t, "ENG-1", thePlan, first.digest, ctx, now);
    expect(second.residue).toEqual([]);
    expect(second.pendingApproval).toEqual([]);
    // The tracker's Markdown rewrite did not make the section read as edited.
    expect(descriptionOf(t)).toContain("## Execution Plan");
    expect(descriptionOf(t)).toContain("* ship it");
    expect(t.issue("ENG-4").state).toEqual(memoryState("duplicate"));
    expect(t.duplicates).toContainEqual(["ENG-4", "ENG-2"]);
    expect(t.issue("ENG-2").priority).toBe(2);
    expect(t.blocks).toContainEqual(["ENG-2", "ENG-3"]);
    expect(t.blocks).not.toContainEqual(["ENG-3", "ENG-2"]);

    const written = t.writes.length;
    const third = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    expect(third.applied).toEqual([]);
    expect(third.pendingApproval).toEqual([]);
    expect(t.writes.length).toBe(written);

    const snap = await fetchSnapshot(t, "ENG-1", ctx);
    expect(lint(snap).map((x) => x.code)).not.toContain("plan-stale");
  });

  it("writes in a fixed order: relations, priorities, closures, the description last", async () => {
    const t = epicTracker();
    const first = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    t.writes.length = 0;
    await applyPlan(t, "ENG-1", thePlan, first.digest, ctx, now);
    const kinds = t.writes
      .map((w) => w.split(" ").slice(0, 3).join(" "))
      .filter((w) => !w.startsWith("postComment"));
    const rank = (w: string): number =>
      w.startsWith("unrelate")
        ? 0
        : w.startsWith("relate") && w.includes("blocks")
          ? 1
          : w.startsWith("updateIssue") && w.endsWith("priority")
            ? 2
            : w.startsWith("updateIssue")
              ? 4
              : 3;
    const ranks = kinds.map(rank);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(ranks.at(-1)).toBe(4);
    expect(t.writes.at(-2)).toBe("updateIssue ENG-1 description");
    expect(t.writes.at(-1)).toBe("postComment ENG-1");
  });

  it("closes as a duplicate by comment, then the relation, then the state", async () => {
    const t = epicTracker();
    const first = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    t.writes.length = 0;
    await applyPlan(t, "ENG-1", thePlan, first.digest, ctx, now);
    const closure = t.writes.filter((w) => w.includes("ENG-4"));
    expect(closure).toEqual([
      "postComment ENG-4",
      "relate ENG-4 duplicate ENG-2",
      "transition ENG-4 duplicate",
    ]);
    expect(t.commentsOn("ENG-4")[0]).toContain(
      "Closed as **Duplicate** by `/jig:plan-epic` on ENG-1: same scope",
    );
  });

  it("closes as done or canceled without a duplicate relation", async () => {
    const t = epicTracker();
    const p = plan({
      lanes: [{ name: "backend", issues: ["ENG-2"] }],
      closures: [
        { issue: "ENG-3", as: "done", reason: "shipped" },
        { issue: "ENG-4", as: "canceled", reason: "superseded" },
      ],
    });
    const first = await applyPlan(t, "ENG-1", p, null, ctx, now);
    await applyPlan(t, "ENG-1", p, first.digest, ctx, now);
    expect(t.issue("ENG-3").state).toEqual(memoryState("done"));
    expect(t.issue("ENG-4").state).toEqual(memoryState("canceled"));
    expect(t.duplicates).toEqual([]);
  });

  it("converges when the batch adds a blocker from outside the epic", async () => {
    const t = epicTracker();
    const external = plan({
      edges: [
        { from: "ENG-3", to: "ENG-2", kind: "dependency", reason: "existing" },
        { from: "ENG-8", to: "ENG-4", kind: "dependency", reason: "external" },
      ],
      lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
    });
    const proposal = await applyPlan(t, "ENG-1", external, null, ctx, now);
    const result = await applyPlan(
      t,
      "ENG-1",
      external,
      proposal.digest,
      ctx,
      now,
    );
    expect(result.residue).toEqual([]);
    expect(t.blocks).toContainEqual(["ENG-8", "ENG-4"]);
    expect(descriptionOf(t)).toContain("ENG-8 (dependency)");
    const retry = await applyPlan(t, "ENG-1", external, null, ctx, now);
    expect(retry.applied).toEqual([]);
  });

  it("refuses to wire a blocker onto a finished outside issue before any write", async () => {
    const t = epicTracker();
    t.issue("ENG-8").state = memoryState("canceled");
    const p = plan({
      edges: [
        { from: "ENG-8", to: "ENG-4", kind: "dependency", reason: "external" },
      ],
      lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
    });
    await expect(applyPlan(t, "ENG-1", p, null, ctx, now)).rejects.toThrow(
      /ENG-8: cannot wire a blocker onto a finished issue/,
    );
    expect(t.writes).toEqual([]);
  });

  it("refuses an edge onto an issue the tracker does not have, before any write", async () => {
    const t = epicTracker();
    const p = plan({
      edges: [
        { from: "ENG-99", to: "ENG-4", kind: "dependency", reason: "typo" },
      ],
      lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
    });
    await expect(applyPlan(t, "ENG-1", p, null, ctx, now)).rejects.toThrow(
      /ENG-99: no such issue/,
    );
    expect(t.writes).toEqual([]);
  });
});

describe("applyPlan audit", () => {
  it("leaves one audit comment on the epic naming each row and the digest", async () => {
    const t = epicTracker();
    const first = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    await applyPlan(t, "ENG-1", thePlan, first.digest, ctx, now);
    const comments = t.commentsOn("ENG-1");
    expect(comments).toHaveLength(2);
    const [mechanical, approved] = comments as [string, string];
    expect(mechanical).toContain("**/jig:plan-epic applied**");
    expect(mechanical).toContain("`edge-:ENG-9>ENG-3`");
    expect(mechanical).not.toContain("Approval digest");
    expect(approved).toContain(`Approval digest: \`${first.digest}\``);
    expect(approved).toContain("Last verified: 2026-09-26T00:00:00.000Z");
  });

  it("reports a failed audit comment without hiding the rows that landed", async () => {
    const t = epicTracker();
    t.failOn = (op, args) =>
      op === "postComment" && args === "ENG-1"
        ? new Error("comments unavailable")
        : undefined;
    const r = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    expect(r.applied.map((x) => x.key)).toEqual(["edge-:ENG-9>ENG-3"]);
    expect(r.auditCommentError).toBe("comments unavailable");
    expect(t.blocks).not.toContainEqual(["ENG-9", "ENG-3"]);
  });

  it("posts no audit comment when nothing was applied", async () => {
    const t = epicTracker();
    const first = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    await applyPlan(t, "ENG-1", thePlan, first.digest, ctx, now);
    const comments = t.commentsOn("ENG-1").length;
    await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    expect(t.commentsOn("ENG-1")).toHaveLength(comments);
  });
});
