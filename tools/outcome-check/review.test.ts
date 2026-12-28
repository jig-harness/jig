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
  it("records a recommendation with evidence, leaves independence unverified and never reverses automatically", () => {
    const result = reviewChange(
      goal,
      {
        reviewer: "independent-reviewer",
        evidence: ["outcome record"],
        recommendation: "revisit",
      },
      "regressed",
    );
    expect(result.independence).toBe("unverified");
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
    expect(owner.independence).toBe("not-independent");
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
    const blankTeam = reviewChange(
      goal,
      {
        reviewer: "alice",
        teams: [" "],
        evidence: ["outcome record"],
        recommendation: "retain",
      },
      "improved",
    );
    expect(blankTeam.recommendation).toBeNull();
    expect(blankTeam.problems).toContain("a reviewer team is empty");
    const bareAt = reviewChange(
      goal,
      {
        reviewer: "@",
        evidence: ["outcome record"],
        recommendation: "retain",
      },
      "improved",
    );
    expect(bareAt.independence).toBe("not-independent");
    expect(bareAt.reviewer).toBeNull();
    expect(bareAt.recommendation).toBeNull();
    expect(bareAt.problems).toContain("the reviewer is missing");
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

  it("refuses a reviewer matching the owner under case or @ normalization", () => {
    for (const reviewer of [
      "Example/Checkout-Team",
      "@example/checkout-team",
      " @@  Example/Checkout-Team ",
      "  @Example/Checkout-Team ",
    ]) {
      const result = reviewChange(
        goal,
        {
          reviewer,
          evidence: ["outcome record"],
          recommendation: "retain",
        },
        "improved",
      );
      expect(result.recommendation).toBeNull();
      expect(result.problems).toContain(
        "the reviewer owns the goal and is not independent",
      );
    }
  });

  it("refuses a reviewer whose declared team matches the goal owner", () => {
    const result = reviewChange(
      goal,
      {
        reviewer: "alice",
        teams: ["example/other-team", "@  Example/Checkout-Team"],
        evidence: ["outcome record"],
        recommendation: "retain",
      },
      "improved",
    );
    expect(result.independence).toBe("not-independent");
    expect(result.recommendation).toBeNull();
    expect(result.problems).toContain(
      "the reviewer belongs to the goal's owning team and is not independent",
    );
  });

  it("reports independence as unverified when no conflict is detected", () => {
    const withTeams = reviewChange(
      goal,
      {
        reviewer: "alice",
        teams: ["example/product-review"],
        evidence: ["outcome record"],
        recommendation: "retain",
      },
      "improved",
    );
    expect(withTeams.independence).toBe("unverified");
    expect(withTeams.teams).toEqual(["example/product-review"]);
    expect(withTeams.recommendation).toBe("retain");
    const withoutTeams = reviewChange(
      goal,
      {
        reviewer: "alice",
        evidence: ["outcome record"],
        recommendation: "retain",
      },
      "improved",
    );
    expect(withoutTeams.independence).toBe("unverified");
    expect(withoutTeams.teams).toEqual([]);
    expect(withoutTeams.recommendation).toBe("retain");
  });

  it("withholds a recommendation until an independent reviewer is recorded", () => {
    const result = reviewChange(goal, undefined, "improved");
    expect(result.independence).toBe("not-independent");
    expect(result.recommendation).toBeNull();
    expect(result.problems).toContain("no independent reviewer recorded");
    expect(result.automaticReversal).toBe(false);
  });
});
