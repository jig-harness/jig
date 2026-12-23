/**
 * The epic planner warns before code is written when a child's issue size
 * maps to an expected changed-line range over pull_requests.size_budget.
 */
import { describe, expect, it } from "bun:test";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import { planEpicSettings } from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { ctx, now } from "./apply-fixtures.ts";
import { plannedEpic } from "./placement-fixtures.ts";

describe("lint: size over the pull-request budget", () => {
  it("warns when a child's size implies or may exceed the budget", async () => {
    const t = await plannedEpic();
    const snap = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    const range = { size: "xl", min: 701, max: 1200 };
    const child = snap.children[0];
    if (child === undefined) throw new Error("the snapshot has no child");
    child.size = "xl";
    const found = lint(snap, {
      sizeBudget: 600,
      sizeRanges: [range],
    }).filter((f) => f.code === "size-over-budget");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      severity: "warn",
      issue: child.identifier,
    });
    expect(found[0]?.message).toContain("implies a pull request over");
    const may = lint(snap, {
      sizeBudget: 1000,
      sizeRanges: [range],
    }).filter((f) => f.code === "size-over-budget");
    expect(may[0]?.message).toContain("upper end is over");
    expect(
      lint(snap, { sizeBudget: 2000, sizeRanges: [range] }).some(
        (f) => f.code === "size-over-budget",
      ),
    ).toBe(false);
  });

  it("flows pull_requests size settings into lint when plan_epic is omitted and ignores unrelated pull_requests errors", async () => {
    const settings = planEpicSettings({
      pull_requests: {
        branch_name: "invalid-no-key",
        size_budget: 500,
        size_ranges: [{ size: "xl", min: 701, max: 1200 }],
      },
    });
    const t = await plannedEpic();
    const snap = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });
    const child = snap.children[0];
    if (child === undefined) throw new Error("the snapshot has no child");
    child.size = "xl";
    const found = lint(snap, {
      sizeBudget: settings.sizeBudget,
      sizeRanges: settings.sizeRanges,
    }).filter((f) => f.code === "size-over-budget");
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain("implies a pull request over");
  });
});
