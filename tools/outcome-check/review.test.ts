/**
 * A later independent reviewer's recommendation: retain an improvement,
 * revisit a result without a verdict, or revert a regression. A reviewer
 * who owns the goal or offers no evidence is not independent, and no
 * recommendation ever reverses a change automatically.
 */
import { describe, expect, it } from "bun:test";
import type { Goal } from "./handoff.ts";
import { reviewChange, suggestedFor } from "./review.ts";

const goal = { owner: "example/checkout-team" } as Pick<Goal, "owner">;

describe("suggestedFor", () => {
  it("retains an improvement, revisits an open question and reverts a regression", () => {
    expect(suggestedFor("improved")).toBe("retain");
    expect(suggestedFor("inconclusive")).toBe("revisit");
    expect(suggestedFor("pending")).toBe("revisit");
    expect(suggestedFor("overdue")).toBe("revisit");
    expect(suggestedFor("regressed")).toBe("revert");
  });
});

describe("reviewChange", () => {
  it("recommends independently with evidence and never reverses automatically", () => {
    const result = reviewChange(
      goal,
      {
        reviewer: "independent-reviewer",
        evidence: ["outcome record"],
        recommendation: "revisit",
      },
      "regressed",
    );
    expect(result.independent).toBe(true);
    expect(result.recommendation).toBe("revisit");
    expect(result.suggested).toBe("revert");
    expect(result.automaticReversal).toBe(false);
  });

  it("refuses a reviewer that owns the goal or offers no evidence", () => {
    const owner = reviewChange(
      goal,
      { reviewer: goal.owner, evidence: ["outcome record"] },
      "improved",
    );
    expect(owner.independent).toBe(false);
    expect(owner.recommendation).toBeNull();
    expect(owner.problems).toContain(
      "the reviewer owns the goal and is not independent",
    );
    const noEvidence = reviewChange(
      goal,
      { reviewer: "independent-reviewer", evidence: [] },
      "improved",
    );
    expect(noEvidence.recommendation).toBeNull();
    expect(noEvidence.problems).toContain("the reviewer gave no evidence");
  });

  it("attributes no recommendation to a reviewer who recorded none", () => {
    const result = reviewChange(
      goal,
      { reviewer: "independent-reviewer", evidence: ["outcome record"] },
      "regressed",
    );
    expect(result.recommendation).toBeNull();
    expect(result.problems).toContain(
      "the reviewer recorded no recommendation",
    );
  });

  it("withholds a recommendation until an independent reviewer is recorded", () => {
    const result = reviewChange(goal, undefined, "improved");
    expect(result.recommendation).toBeNull();
    expect(result.problems).toContain("no independent reviewer recorded");
    expect(result.automaticReversal).toBe(false);
  });
});
