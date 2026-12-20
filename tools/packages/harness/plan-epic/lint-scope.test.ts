/**
 * The planner's lint for an epic that moved: a child the execution plan
 * leaves out (`not-in-plan`), a block it cannot read, and a not-started
 * child that carries a sign the epic's scope may not need it
 * (`scope-candidate`).
 */
import { describe, expect, it } from "bun:test";
import { applyPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import {
  DEFAULT_SCOPE,
  type PlanEpicScope,
} from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { ctx, descriptionOf, now } from "./apply-fixtures.ts";
import { plan } from "./fixtures.ts";
import { memoryIssue, memoryState } from "./memory-tracker.ts";
import {
  addChild,
  basePlan,
  epicOfTwo,
  plannedEpic,
} from "./placement-fixtures.ts";

const read = async (t: Awaited<ReturnType<typeof plannedEpic>>) =>
  fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });

describe("lint: an open child the execution plan leaves out", () => {
  it("reports it as a warning that names the remedy", async () => {
    const t = await plannedEpic();
    expect(lint(await read(t)).map((f) => f.code)).not.toContain("not-in-plan");
    addChild(t, "ENG-4");
    const found = lint(await read(t)).filter((f) => f.code === "not-in-plan");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "warn", issue: "ENG-4" });
    expect(found[0]?.message).toContain(
      "the dispatcher holds it until the epic is planned again",
    );
    expect(found[0]?.message).toContain("/jig:plan-epic ENG-1");
  });

  it("says nothing for an epic whose description carries no block", async () => {
    const t = epicOfTwo();
    addChild(t, "ENG-4");
    expect(lint(await read(t)).map((f) => f.code)).not.toContain("not-in-plan");
  });

  it("reports a block it cannot read as its own finding and does not crash", async () => {
    const t = await plannedEpic();
    t.issue("ENG-1").description = t
      .issue("ENG-1")
      .description.replace(/"epic": "ENG-1"/, '"epic": 7');
    const codes = lint(await read(t)).map((f) => f.code);
    expect(codes).toContain("plan-block-malformed");
    expect(codes).not.toContain("not-in-plan");
    t.issue("ENG-1").description = descriptionOf(t).replace(
      '"intent"',
      "not json",
    );
    expect(lint(await read(t)).map((f) => f.code)).toContain(
      "plan-block-malformed",
    );
  });
});

describe("lint: scope candidates", () => {
  /** ENG-3 waits on ENG-77, an open issue outside the epic. */
  async function waitingOnOutsideWork() {
    const t = await plannedEpic();
    t.add(memoryIssue("ENG-77"));
    t.block("ENG-77", "ENG-3");
    return t;
  }

  /** ENG-3 carries an approved override down to Low (4). */
  async function lowered(blocksOther = false) {
    const t = epicOfTwo();
    if (blocksOther) t.block("ENG-3", "ENG-2");
    const p = plan({
      ...basePlan,
      edges: blocksOther
        ? [
            {
              from: "ENG-3",
              to: "ENG-2",
              kind: "dependency" as const,
              reason: "ENG-2 needs ENG-3",
            },
          ]
        : [],
      priorityOverrides: [
        { issue: "ENG-3", priority: 4, reason: "the customer can wait" },
      ],
    });
    const proposed = await applyPlan(t, "ENG-1", p, null, ctx, now);
    await applyPlan(t, "ENG-1", p, proposed.digest, ctx, now);
    return t;
  }

  const candidates = (
    snap: Awaited<ReturnType<typeof read>>,
    scope?: PlanEpicScope,
  ) =>
    lint(snap, scope === undefined ? {} : { scope }).filter(
      (f) => f.code === "scope-candidate",
    );

  it("reports a not-started child that waits on work outside the epic", async () => {
    const t = await waitingOnOutsideWork();
    const found = candidates(await read(t));
    expect(found.map((f) => [f.issue, f.severity])).toEqual([
      ["ENG-3", "info"],
    ]);
    expect(found[0]?.message).toContain("waits on ENG-77");
  });

  it("does not report a child that has started, or one outside work no longer blocks", async () => {
    const t = await waitingOnOutsideWork();
    t.issue("ENG-3").state = memoryState("in_progress");
    expect(candidates(await read(t))).toEqual([]);
    t.issue("ENG-3").state = memoryState("todo");
    t.issue("ENG-77").state = memoryState("done");
    expect(candidates(await read(t))).toEqual([]);
  });

  it("reports a child whose live priority and rule priority are both below the baseline", async () => {
    const t = await lowered();
    expect(t.issue("ENG-3").priority).toBe(4);
    const found = candidates(await read(t));
    expect(found.map((f) => f.issue)).toEqual(["ENG-3"]);
    expect(found[0]?.message).toContain("priority is Low");
  });

  it("never reports a child the rule promotes because it blocks other work", async () => {
    const t = await lowered(true);
    expect(t.issue("ENG-3").priority).toBe(2);
    expect(candidates(await read(t))).toEqual([]);
  });

  it("follows the signs setting", async () => {
    const t = await waitingOnOutsideWork();
    const snap = await read(t);
    const signs = (s: PlanEpicScope["signs"]) =>
      candidates(snap, { ...DEFAULT_SCOPE, signs: s }).length;
    expect([
      signs("both"),
      signs("outside_work"),
      signs("priority_rule"),
      signs("none"),
    ]).toEqual([1, 1, 0, 0]);
    const lowTracker = await lowered();
    const low = await read(lowTracker);
    const lowSigns = (s: PlanEpicScope["signs"]) =>
      candidates(low, { ...DEFAULT_SCOPE, signs: s }).length;
    expect([
      lowSigns("both"),
      lowSigns("outside_work"),
      lowSigns("priority_rule"),
      lowSigns("none"),
    ]).toEqual([1, 0, 1, 0]);
  });

  it("reports for an epic without a priority nothing on the priority sign", async () => {
    const t = await lowered();
    t.issue("ENG-1").priority = 0;
    expect(candidates(await read(t))).toEqual([]);
  });

  it("says in report mode that no move is proposed", async () => {
    const t = await waitingOnOutsideWork();
    const [found] = candidates(await read(t), {
      ...DEFAULT_SCOPE,
      candidates: "report",
    });
    expect(found?.message).toContain("only reports it");
  });
});

describe("lint: an in-progress child the plan leaves out", () => {
  it("does not say the dispatcher holds it", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { state: memoryState("in_progress") });
    addChild(t, "ENG-5");
    const found = lint(await read(t)).filter((f) => f.code === "not-in-plan");
    const message = (issue: string) =>
      found.find((f) => f.issue === issue)?.message ?? "";
    expect(message("ENG-5")).toContain("the dispatcher holds it");
    expect(message("ENG-4")).toContain("is under way (In Progress)");
    expect(message("ENG-4")).toContain("raises no need");
    expect(message("ENG-4")).not.toContain("the dispatcher holds it");
  });
});
