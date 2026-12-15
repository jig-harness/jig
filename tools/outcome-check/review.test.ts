/**
 * A later independent reviewer's recommendation: retain an improvement,
 * revisit a result without a verdict, or revert a regression. A reviewer
 * who owns the goal or offers no evidence is not independent, and no
 * recommendation ever reverses a change automatically.
 */
import { describe, expect, it } from "bun:test";
import type { Goal } from "./handoff.ts";
import { recommendationFor, reviewChange } from "./review.ts";

const goal = { owner: "example/checkout-team" } as Pick<Goal, "owner">;

describe("recommendationFor", () => {
  it("retains an improvement, revisits an open question and reverts a regression", () => {
    expect(recommendationFor("improved")).toBe("retain");
    expect(recommendationFor("inconclusive")).toBe("revisit");
    expect(recommendationFor("pending")).toBe("revisit");
    expect(recommendationFor("overdue")).toBe("revisit");
    expect(recommendationFor("regressed")).toBe("revert");
  });
});

describe("reviewChange", () => {
  it("recommends independently with evidence and never reverses automatically", () => {
    const result = reviewChange(
      goal,
      { reviewer: "independent-reviewer", evidence: ["outcome record"] },
      "regressed",
    );
    expect(result.independent).toBe(true);
    expect(result.recommendation).toBe("revert");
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

  it("withholds a recommendation until an independent reviewer is recorded", () => {
    const result = reviewChange(goal, undefined, "improved");
    expect(result.recommendation).toBeNull();
    expect(result.problems).toContain("no independent reviewer recorded");
    expect(result.automaticReversal).toBe(false);
  });
});
