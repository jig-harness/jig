/**
 * The outcome check's verdict: improved, regressed or inconclusive after a
 * comparable comparison window, pending or overdue before a live
 * observation, and never settled by a historical replay. A repeat
 * observation reopens a finding without triggering its own fix.
 */
import { describe, expect, it } from "bun:test";
import type { Admission } from "./admission.ts";
import type { Goal, Observation } from "./handoff.ts";
import { compareOutcome, reopenFindings, verdictOf } from "./verdict.ts";

const goal: Goal = {
  effect: "Task completion rises",
  scope: "checkout",
  baseline: {
    value: 0.62,
    unit: "share",
    window: { fromMs: 1000, toMs: 2000 },
  },
  direction: "increase",
  regressionTolerance: 0.02,
  comparisonWindow: { fromMs: 3000, toMs: 4000 },
  owner: "example/checkout-team",
  dueDateMs: 5000,
  reconsider: ["the baseline changes"],
};

const admission: Admission = {
  baseline: {
    conflictShare: 0.1,
    validationWaitMinutes: 20,
    completedWork: 40,
    denominator: "merged pull requests",
  },
  followUp: {
    conflictShare: 0.11,
    validationWaitMinutes: 21,
    completedWork: 42,
    denominator: "merged pull requests",
  },
};

const live = (value: number, atMs = 3500): Observation => ({
  atMs,
  value,
  source: "live",
});

const historical = (value: number): Observation => ({
  atMs: 3500,
  value,
  source: "historical-replay",
});

describe("verdictOf", () => {
  it("reads improved when the outcome moves in the expected direction", () => {
    const verdict = verdictOf(goal, admission, [live(0.67)], 4500);
    expect(verdict.status).toBe("improved");
    expect(verdict.outcomeValue).toBeCloseTo(0.67);
    expect(verdict.reason).toContain("improved on baseline");
  });

  it("reads improved for a decrease goal when the outcome falls", () => {
    const decrease: Goal = {
      ...goal,
      direction: "decrease",
      baseline: { ...goal.baseline, value: 400 },
      regressionTolerance: 0.05,
    };
    const verdict = verdictOf(decrease, admission, [live(360)], 4500);
    expect(verdict.status).toBe("improved");
  });

  it("reads regressed when the outcome moves the wrong way beyond tolerance", () => {
    const verdict = verdictOf(goal, admission, [live(0.55)], 4500);
    expect(verdict.status).toBe("regressed");
    expect(verdict.reason).toContain("regressed beyond tolerance");
  });

  it("reads inconclusive when the outcome stays within tolerance of the baseline", () => {
    const slightlyWorse = verdictOf(goal, admission, [live(0.61)], 4500);
    expect(slightlyWorse.status).toBe("inconclusive");
    expect(slightlyWorse.reason).toContain("within tolerance of baseline");
    const slightlyBetter = verdictOf(goal, admission, [live(0.621)], 4500);
    expect(slightlyBetter.status).toBe("inconclusive");
    expect(slightlyBetter.reason).toContain("within tolerance of baseline");
    expect(verdictOf(goal, admission, [live(0.6324)], 4500).status).toBe(
      "inconclusive",
    );
    expect(verdictOf(goal, admission, [live(0.6076)], 4500).status).toBe(
      "inconclusive",
    );
  });

  it("requires a decrease goal to move beyond tolerance before reading improved", () => {
    const decrease: Goal = {
      ...goal,
      direction: "decrease",
      baseline: { ...goal.baseline, value: 400 },
      regressionTolerance: 0.05,
    };
    expect(verdictOf(decrease, admission, [live(390)], 4500).status).toBe(
      "inconclusive",
    );
    expect(verdictOf(decrease, admission, [live(380)], 4500).status).toBe(
      "inconclusive",
    );
    expect(verdictOf(decrease, admission, [live(379)], 4500).status).toBe(
      "improved",
    );
  });
});

describe("verdictOf waiting and historical replay", () => {
  it("reads pending before the due date and overdue after it with no live observation", () => {
    expect(verdictOf(goal, admission, [], 4500).status).toBe("pending");
    expect(verdictOf(goal, admission, [], 6000).status).toBe("overdue");
  });

  it("never lets a historical replay settle a live obligation", () => {
    const pending = verdictOf(goal, admission, [historical(0.9)], 4500);
    expect(pending.status).toBe("pending");
    expect(pending.reason).toContain("historical replay");
    expect(pending.historicalReplayed).toBe(1);
    const overdue = verdictOf(goal, admission, [historical(0.9)], 6000);
    expect(overdue.status).toBe("overdue");
    expect(overdue.reason).toContain("historical replay");
  });

  it("ignores a live observation outside the comparison window", () => {
    expect(verdictOf(goal, admission, [live(0.9, 2500)], 4500).status).toBe(
      "pending",
    );
  });
});

describe("verdictOf window value and as-of moment", () => {
  it("prevents a verdict for more than one live window value", () => {
    const verdict = verdictOf(
      goal,
      admission,
      [live(1, 3400), live(0, 3600)],
      4500,
    );
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.outcomeValue).toBeNull();
    expect(verdict.reason).toContain("2 live values");
  });

  it("reads nothing observed after the moment asked about", () => {
    expect(
      verdictOf(goal, admission, [live(0.67, 3900)], 3800).liveObservations,
    ).toBe(0);
    expect(
      reopenFindings(
        [{ id: "f-1", status: "closed" }],
        [{ ...live(0.67, 3900), finding: "f-1", recurrence: true }],
        3800,
      ).reopened,
    ).toEqual([]);
  });
});

describe("verdictOf comparable windows", () => {
  it("prevents a verdict for a missing or changed completed-work denominator", () => {
    const missing = verdictOf(
      goal,
      {
        ...admission,
        followUp: { ...admission.followUp, completedWork: null },
      },
      [live(0.67)],
      4500,
    );
    expect(missing.status).toBe("inconclusive");
    expect(missing.reason).toContain("verdict prevented");
    expect(missing.reason).toContain(
      "follow-up window has no completed-work denominator",
    );
    const changed = verdictOf(
      goal,
      {
        ...admission,
        followUp: { ...admission.followUp, denominator: "merged issues" },
      },
      [live(0.67)],
      4500,
    );
    expect(changed.status).toBe("inconclusive");
    expect(changed.reason).toContain("completed-work denominator changed");
  });

  it("waits to judge until the comparison window ends", () => {
    expect(verdictOf(goal, admission, [live(0.67, 3500)], 3500).status).toBe(
      "pending",
    );
  });
});

describe("reopenFindings", () => {
  it("reopens a closed finding on a repeat observation without triggering a fix", () => {
    expect(
      reopenFindings(
        [
          { id: "f-1", status: "closed" },
          { id: "f-2", status: "open" },
        ],
        [
          {
            atMs: 3500,
            value: 0.67,
            source: "live",
            finding: "f-1",
            recurrence: true,
          },
        ],
        4500,
      ),
    ).toEqual({ reopened: ["f-1"], fixesTriggered: 0 });
  });

  it("leaves a finding alone when the observation is not a recurrence", () => {
    expect(
      reopenFindings([{ id: "f-1", status: "closed" }], [live(0.67)], 4500)
        .reopened,
    ).toEqual([]);
  });
});

describe("compareOutcome", () => {
  it("distinguishes tiny tolerances from movement outside their rounded bounds", () => {
    const tiny: Goal = {
      ...goal,
      baseline: { ...goal.baseline, value: 1 },
      regressionTolerance: 1e-14,
    };
    expect(compareOutcome(tiny, 1.00000000000001).status).toBe("inconclusive");
    expect(compareOutcome(tiny, 0.99999999999999).status).toBe("inconclusive");
    expect(compareOutcome(tiny, 1.0000000000000102).status).toBe("improved");
    expect(compareOutcome(tiny, 0.9999999999999899).status).toBe("regressed");
  });

  it("is the rule the verdict applies to one outcome value", () => {
    expect(compareOutcome(goal, 0.7).status).toBe("improved");
    expect(compareOutcome(goal, 0.4).status).toBe("regressed");
    expect(compareOutcome(goal, 0.61).status).toBe("inconclusive");
    expect(compareOutcome(goal, 0.621).status).toBe("inconclusive");
    expect(compareOutcome({ ...goal, direction: "decrease" }, 0.4).status).toBe(
      "improved",
    );
    expect(
      compareOutcome({ ...goal, regressionTolerance: 0 }, 0.621).status,
    ).toBe("improved");
  });
});
