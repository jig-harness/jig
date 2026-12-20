/**
 * A child added after the plan: `init-plan` places it in a lane of its own
 * with no edge, the section holds it as a human gate until a session has
 * assessed it, its rule priority and any edge wait for the approval, and a
 * provisional render writes the rest without leaving it eligible.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import {
  computeChangeset,
  digest,
} from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import {
  PENDING_HOLD_REASON,
  PENDING_PLACED_HOLD_REASON,
  PLACED_HOLD_REASON,
} from "../../../../packages/harness/src/skills/plan-epic/lib/placement.ts";
import {
  checkPlan,
  parsePlan,
} from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import { readExecutionPlan } from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import { recoverPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import {
  initNotices,
  main,
} from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { ctx, descriptionOf, now } from "./apply-fixtures.ts";
import { type MemoryTracker, memoryIssue } from "./memory-tracker.ts";
import {
  addChild,
  basePlan,
  plannedEpic,
  replan,
} from "./placement-fixtures.ts";
import { fakeRuntime } from "./runtime-fixtures.ts";
import type {
  Plan,
  Snapshot,
} from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";

/** The step of the rendered block for `issue`. */
function stepOf(description: string, issue: string) {
  return readExecutionPlan(description)?.steps.find((s) => s.issue === issue);
}

describe("init-plan places a child added after the plan", () => {
  it("puts it in a lane of its own with no edge, unassessed", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4");
    const { plan } = await replan(t);
    expect(plan.placed).toEqual([{ issue: "ENG-4", assessed: false }]);
    expect(plan.lanes).toContainEqual({
      name: "ENG-4 — added after planning",
      issues: ["ENG-4"],
    });
    expect(plan.lanes.some((l) => /^TODO/.test(l.name))).toBe(false);
    expect(plan.edges).toEqual([]);
    expect(plan.gates ?? []).toEqual([]);
  });

  it("places nothing when there is no earlier plan (first planning)", async () => {
    const t = await plannedEpic();
    t.issue("ENG-1").description = "## Outcome\n\n- ship it";
    addChild(t, "ENG-4");
    const { plan } = await replan(t);
    expect(plan.placed).toBeUndefined();
    expect(plan.lanes.some((l) => /^TODO/.test(l.name))).toBe(true);
  });

  it("keeps today's handling for a new child that has a live blocker with an open sibling", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4");
    t.block("ENG-2", "ENG-4");
    const { plan } = await replan(t);
    expect(plan.placed).toEqual([{ issue: "ENG-4", assessed: false }]);
    expect(plan.lanes.find((l) => /^TODO/.test(l.name))?.issues).toEqual([
      "ENG-4",
    ]);
    expect(plan.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["ENG-2>ENG-4"]);
    expect(plan.edges[0]?.reason).toContain("confirm, re-kind or drop");
  });

  it("does not carry the planner's own hold back into gates, and places the child again until it is assessed", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4");
    const first = await replan(t);
    await applyPlan(t, "ENG-1", first.plan, null, ctx, now);
    expect(descriptionOf(t)).toContain(`ENG-4 — human: ${PLACED_HOLD_REASON}`);
    const prior = recoverPlan(descriptionOf(t));
    expect(prior?.gates.map((g) => g.issue)).toEqual(["ENG-4"]);

    const again = await replan(t);
    expect(again.plan.gates ?? []).toEqual([]);
    expect(again.plan.placed).toEqual([{ issue: "ENG-4", assessed: false }]);
    // Its lane is the one the earlier plan gave it.
    expect(again.plan.lanes).toContainEqual({
      name: "ENG-4 — added after planning",
      issues: ["ENG-4"],
    });
  });

  it("does not place a child that stays assessed once the hold is gone", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4");
    const first = await replan(t, (p) => {
      p.placed = [{ issue: "ENG-4", assessed: true }];
    });
    await applyPlan(t, "ENG-1", first.plan, null, ctx, now);
    expect(descriptionOf(t)).not.toContain(PLACED_HOLD_REASON);
    expect((await replan(t)).plan.placed).toBeUndefined();
  });
});

describe("the plan holds a placed child until it is assessed", () => {
  it("renders an unassessed placed child as a human gate, in the section and in the block", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4");
    const { plan } = await replan(t);
    const r = await applyPlan(t, "ENG-1", plan, null, ctx, now);
    expect(r.pendingApproval).toEqual([]);
    const description = descriptionOf(t);
    expect(stepOf(description, "ENG-4")?.gate).toBe("human");
    expect(stepOf(description, "ENG-4")?.lane).toBe(
      "ENG-4 — added after planning",
    );
    expect(stepOf(description, "ENG-3")?.gate).toBe("agent");
    expect(
      readExecutionPlan(description)?.gates.find((g) => g.issue === "ENG-4")
        ?.reason,
    ).toBe(PLACED_HOLD_REASON);
    expect(description).toContain("ENG-4 ");
    expect(description).toContain("⬡ human gate");
  });

  it("lifts the hold once the session sets assessed", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4");
    const { plan } = await replan(t);
    await applyPlan(t, "ENG-1", plan, null, ctx, now);
    plan.placed = [{ issue: "ENG-4", assessed: true }];
    await applyPlan(t, "ENG-1", plan, null, ctx, now);
    expect(stepOf(descriptionOf(t), "ENG-4")?.gate).toBe("agent");
    expect(descriptionOf(t)).not.toContain(PLACED_HOLD_REASON);
  });

  it("does not hold a child that already waits on a person by its label, and never lists a hold in the plan's own gates", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { labels: ["hitl"] });
    const { snap, plan } = await replan(t);
    const cs = computeChangeset(snap, plan);
    const render = cs.rows.find((r) => r.op.op === "renderPlan")?.op;
    expect(render?.op === "renderPlan" ? render.markdown : "").not.toContain(
      PLACED_HOLD_REASON,
    );
    plan.gates = [
      { issue: "ENG-3", gate: "human", reason: PLACED_HOLD_REASON },
    ];
    expect(checkPlan(snap, plan).join("\n")).toContain("remove the gate");
  });
});

describe("placed in plan.json", () => {
  const snapshotOf = async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4");
    return (await replan(t)).snap;
  };

  it("is parsed strictly and checked against the open children", async () => {
    const snap = await snapshotOf();
    const base = {
      epic: "ENG-1",
      intent: "x",
      lanes: [{ name: "core", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
    };
    expect(() => parsePlan({ ...base, placed: [{ issue: "ENG-4" }] })).toThrow(
      /assessed/,
    );
    expect(() =>
      parsePlan({
        ...base,
        placed: [{ issue: "ENG-4", assessed: false, extra: 1 }],
      }),
    ).toThrow(/unknown key/);
    const dup = parsePlan({
      ...base,
      placed: [
        { issue: "ENG-4", assessed: false },
        { issue: "ENG-4", assessed: true },
        { issue: "ENG-77", assessed: false },
      ],
    });
    const problems = checkPlan(snap, dup).join("\n");
    expect(problems).toContain("placed[1]: ENG-4 already appears in placed");
    expect(problems).toContain("placed[2]: ENG-77 is not an open child");
  });
});

describe("a placed child's edge and priority wait for the approval", () => {
  /** ENG-4 added with Low priority and an edge from ENG-2, assessed. */
  async function withEdge() {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { priority: 4 });
    const { snap, plan } = await replan(t, (p) => {
      p.placed = [{ issue: "ENG-4", assessed: true }];
      p.edges.push({
        from: "ENG-2",
        to: "ENG-4",
        kind: "dependency",
        reason: "needs the core",
      });
      p.criticalPathRationale = "The core controls delivery";
      p.lanes = [{ name: "core", issues: ["ENG-2", "ENG-3", "ENG-4"] }];
    });
    return { t, snap, plan };
  }

  it("makes an edge for a placed child an approval row, and its rule priority another", async () => {
    const { snap, plan } = await withEdge();
    const cs = computeChangeset(snap, plan);
    const edge = cs.rows.find((r) => r.key === "edge+:ENG-2>ENG-4");
    expect(edge?.needsApproval).toBe(true);
    expect(edge?.op.op === "addBlocks" ? edge.op.reason : "").toContain(
      "an edge for a child added after planning",
    );
    expect(
      cs.rows.find((r) => r.key.startsWith("prio:ENG-4"))?.needsApproval,
    ).toBe(true);
  });

  it("writes no priority row for a placed child that already has the rule's value", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { priority: 3 });
    const { snap, plan } = await replan(t);
    const cs = computeChangeset(snap, plan);
    expect(cs.rows.map((r) => r.key.split(":")[0])).toEqual(["render"]);
  });

  it("writes the mechanical rows and a section that leaves the pending rows out, and holds each child they touch", async () => {
    const { t, plan } = await withEdge();
    const r = await applyPlan(t, "ENG-1", plan, null, ctx, now);
    expect(r.provisional).toBe(true);
    expect(r.residue).toEqual([]);
    expect(r.pendingApproval.map((x) => x.key).sort()).toEqual([
      "edge+:ENG-2>ENG-4",
      "prio:ENG-4:4>2",
    ]);
    expect(t.blocks).toEqual([]);
    expect(t.issue("ENG-4").priority).toBe(4);
    const description = descriptionOf(t);
    expect(description).toContain("## Execution Plan");
    const block = readExecutionPlan(description);
    expect(block?.edges).toEqual([]);
    // ENG-4 was added after planning, and its hold says so.
    expect(block?.gates.map((g) => [g.issue, g.reason])).toEqual([
      ["ENG-2", PENDING_HOLD_REASON],
      ["ENG-4", PENDING_PLACED_HOLD_REASON],
    ]);
    expect(stepOf(description, "ENG-4")?.gate).toBe("human");
    expect(stepOf(description, "ENG-2")?.gate).toBe("human");
    expect(stepOf(description, "ENG-3")?.gate).toBe("agent");
    // A section written this way does not make the epic read as drifted.
    const after = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    expect(lint(after).map((f) => f.code)).not.toContain("plan-stale");
  });

  it("keeps the digest, and the approved run writes the edge, the priority and the full section without the hold", async () => {
    const { t, snap, plan } = await withEdge();
    const proposed = digest(computeChangeset(snap, plan));
    await applyPlan(t, "ENG-1", plan, null, ctx, now);
    const again = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    expect(digest(computeChangeset(again, plan))).toBe(proposed);

    const done = await applyPlan(t, "ENG-1", plan, proposed, ctx, now);
    expect(done.residue).toEqual([]);
    expect(done.pendingApproval).toEqual([]);
    expect(t.blocks).toEqual([["ENG-2", "ENG-4"]]);
    expect(t.issue("ENG-4").priority).toBe(2);
    const description = descriptionOf(t);
    expect(description).not.toContain(PENDING_HOLD_REASON);
    expect(readExecutionPlan(description)?.gates).toEqual([]);
    expect(
      readExecutionPlan(description)?.edges.map((e) => `${e.from}>${e.to}`),
    ).toEqual(["ENG-2>ENG-4"]);
    expect(stepOf(description, "ENG-4")?.gate).toBe("agent");
    // And nothing is left to write.
    const written = t.writes.length;
    const third = await applyPlan(t, "ENG-1", plan, null, ctx, now);
    expect(third.applied).toEqual([]);
    expect(t.writes.length).toBe(written);
  });

  it("writes no section while any other kind of row waits for approval", async () => {
    const { t, plan } = await withEdge();
    plan.closures.push({
      issue: "ENG-3",
      as: "canceled",
      reason: "not needed",
    });
    plan.lanes = [{ name: "core", issues: ["ENG-2", "ENG-4"] }];
    const before = descriptionOf(t);
    const r = await applyPlan(t, "ENG-1", plan, null, ctx, now);
    expect(r.provisional).toBe(false);
    expect(descriptionOf(t)).toBe(before);
    expect(
      t.writes.some((w) => w.startsWith("updateIssue ENG-1 description")),
    ).toBe(false);
  });
});

/** Run a command over a snapshot and a plan written to a scratch folder, collecting what it prints. */
async function run(
  t: MemoryTracker,
  command: string[],
  files: { snapshot?: Snapshot; plan: Plan },
): Promise<{ code: number; text: string }> {
  const dir = mkdtempSync(join(tmpdir(), "plan-epic-placed-"));
  const lines: string[] = [];
  try {
    const snapshotFile = join(dir, "snapshot.json");
    const planFile = join(dir, "plan.json");
    writeFileSync(planFile, JSON.stringify(files.plan));
    if (files.snapshot !== undefined)
      writeFileSync(snapshotFile, JSON.stringify(files.snapshot));
    const argv = command.flatMap((word) =>
      word === "{snapshot}"
        ? [snapshotFile]
        : word === "{plan}"
          ? [planFile]
          : [word],
    );
    const code = await main(argv, (l) => lines.push(l), fakeRuntime(t));
    return { code, text: lines.join("\n") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the report names each placed child", () => {
  async function proposed(...args: string[]) {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { priority: 4 });
    const { snap, plan } = await replan(t);
    const r = await run(
      t,
      ["propose", "--snapshot", "{snapshot}", "--plan", "{plan}", ...args],
      { snapshot: snap, plan },
    );
    expect(r.code).toBe(0);
    return r.text;
  }

  it("says in text whether it was assessed and that it stands alone", async () => {
    const text = await proposed();
    expect(text).toContain("### Added after planning");
    expect(text).toContain(
      "- ENG-4: not assessed, so held as a human gate until a planning session assesses it; in a lane of its own",
    );
    expect(text).toContain("with no edge");
  });

  it("says the same in JSON", async () => {
    const json = JSON.parse(await proposed("--format", "json")) as {
      placed: Array<Record<string, unknown>>;
    };
    expect(json.placed).toEqual([
      {
        issue: "ENG-4",
        assessed: false,
        lane: "ENG-4 — added after planning",
        ownLane: true,
        edges: [],
      },
    ]);
  });

  it("names it in apply's output too", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { priority: 4 });
    const { plan } = await replan(t);
    const r = await run(t, ["apply", "ENG-1", "--plan", "{plan}"], { plan });
    expect(r.code).toBe(0);
    expect(r.text).toContain("- ENG-4: not assessed");
    expect(r.text).toContain("1 row(s) await approval");
    expect(r.text).toContain("written without them");
  });
});

describe("planning again after a provisional section", () => {
  /** ENG-4 added, assessed, with an edge from ENG-2: its edge and priority wait, and a provisional section holds both ends. */
  async function provisional() {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { priority: 4 });
    const edit = (p: Plan) => {
      p.placed = [{ issue: "ENG-4", assessed: true }];
      p.edges.push({
        from: "ENG-2",
        to: "ENG-4",
        kind: "dependency",
        reason: "needs the core",
      });
      p.criticalPathRationale = "The core controls delivery";
      p.lanes = [{ name: "core", issues: ["ENG-2", "ENG-3", "ENG-4"] }];
    };
    const { plan } = await replan(t, edit);
    await applyPlan(t, "ENG-1", plan, null, ctx, now);
    return { t, edit };
  }

  it("places the child added after planning again, so its hold and its pending edge are not lost", async () => {
    const { t } = await provisional();
    expect(stepOf(descriptionOf(t), "ENG-4")?.gate).toBe("human");
    const again = await replan(t);
    expect(again.plan.edges).toEqual([]);
    expect(again.plan.gates ?? []).toEqual([]);
    // The established sibling at the far end is not "added after planning".
    expect(again.plan.placed).toEqual([{ issue: "ENG-4", assessed: false }]);
    // What was pending is told, not written into the plan's own notes.
    expect(again.plan.notes).toEqual([]);
    expect(initNotices(again.snap).join("\n")).toContain(
      "ENG-4 had an edge or a priority awaiting approval",
    );
    expect(initNotices(again.snap).join("\n")).toContain(
      "ENG-2 was held because a change awaiting approval touched it",
    );
    // A mechanical run keeps the new child held: nothing it was waiting for became eligible unseen.
    await applyPlan(t, "ENG-1", again.plan, null, ctx, now);
    expect(stepOf(descriptionOf(t), "ENG-4")?.gate).toBe("human");
    expect(stepOf(descriptionOf(t), "ENG-2")?.gate).toBe("agent");
  });

  it("still asks for approval when the session gives the edge again", async () => {
    const { t } = await provisional();
    const { snap, plan } = await replan(t, (p) => {
      p.edges.push({
        from: "ENG-2",
        to: "ENG-4",
        kind: "dependency",
        reason: "needs the core",
      });
      p.criticalPathRationale = "The core controls delivery";
      for (const placed of p.placed ?? []) placed.assessed = true;
    });
    const edge = computeChangeset(snap, plan).rows.find(
      (r) => r.key === "edge+:ENG-2>ENG-4",
    );
    expect(edge?.needsApproval).toBe(true);
    await applyPlan(t, "ENG-1", plan, null, ctx, now);
    expect(t.blocks).toEqual([]);
  });

  it("places a child whose move was pending again, with a note to propose it again", async () => {
    const t = await plannedEpic();
    t.add(memoryIssue("ENG-77"));
    t.block("ENG-77", "ENG-3");
    const moved = {
      ...basePlan,
      lanes: [{ name: "core", issues: ["ENG-2"] }],
      moves: [
        {
          issue: "ENG-3",
          sign: "outside-work" as const,
          reason: "waits on outside work",
          to: { newEpic: { title: "Follow-up" } },
        },
      ],
    };
    await applyPlan(t, "ENG-1", moved, null, ctx, now);
    expect(stepOf(descriptionOf(t), "ENG-3")?.lane).toBe("Pending scope move");
    const again = await replan(t);
    expect(again.plan.placed).toContainEqual({
      issue: "ENG-3",
      assessed: false,
    });
    expect(again.plan.notes).toEqual([]);
    expect(initNotices(again.snap).join("\n")).toContain(
      "ENG-3 had a move awaiting approval",
    );
    expect(again.plan.gates ?? []).toEqual([]);
  });
});
