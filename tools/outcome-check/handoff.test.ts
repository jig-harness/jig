/**
 * A delivery goal's capture before the intervention: a complete goal is owed,
 * a missing field is refused, a stated reason owes no check, and linking an
 * intervention once to the Procedures outcome record creates no second
 * obligation when the handoff is replayed.
 */
import { describe, expect, it } from "bun:test";
import {
  checkCapture,
  type Goal,
  type Handoff,
  type Intervention,
  linkIntervention,
  outcomeRecordKey,
} from "./handoff.ts";

const HOUR = 3_600_000;

const intervention: Intervention = {
  repository: "example/app",
  change: "pr#42",
  atMs: 100 * HOUR,
};

function goal(overrides: Partial<Goal> = {}): Goal {
  return {
    effect: "Task completion rises",
    scope: "checkout",
    baseline: {
      value: 0.62,
      unit: "share",
      window: { fromMs: 10 * HOUR, toMs: 90 * HOUR },
    },
    direction: "increase",
    regressionTolerance: 0.02,
    comparisonWindow: { fromMs: 110 * HOUR, toMs: 300 * HOUR },
    owner: "example/checkout-team",
    dueDateMs: 320 * HOUR,
    reconsider: ["the baseline changes"],
    ...overrides,
  };
}

function handoff(overrides: Partial<Handoff> = {}): Handoff {
  return { version: 1, intervention, goal: goal(), ...overrides };
}

describe("checkCapture", () => {
  it("accepts a complete goal captured before the intervention", () => {
    expect(checkCapture(handoff())).toEqual({
      valid: true,
      problems: [],
      owed: true,
      reason: null,
    });
  });

  it("requires the effect, scope and owner", () => {
    expect(
      checkCapture(handoff({ goal: goal({ effect: " " }) })).problems,
    ).toContain("the delivery goal names no intended effect");
    expect(
      checkCapture(handoff({ goal: goal({ scope: "" }) })).problems,
    ).toContain("the delivery goal names no scope");
    expect(
      checkCapture(handoff({ goal: goal({ owner: " " }) })).problems,
    ).toContain("the delivery goal names no owner");
  });

  it("requires a baseline, direction, tolerance and comparison window", () => {
    const problems = checkCapture(
      handoff({
        goal: goal({
          baseline: {
            value: Number.NaN,
            unit: "",
            window: { fromMs: 0, toMs: 0 },
          },
          direction: "flat" as Goal["direction"],
          regressionTolerance: -1,
          comparisonWindow: { fromMs: 300 * HOUR, toMs: 200 * HOUR },
        }),
      }),
    ).problems;
    expect(problems).toContain("the baseline has no value");
    expect(problems).toContain("the baseline names no unit");
    expect(problems).toContain(
      "the baseline window does not end after it starts",
    );
    expect(problems).toContain(
      "the delivery goal's direction must be increase or decrease",
    );
    expect(problems).toContain(
      "the delivery goal's tolerance for regressions must be zero or more",
    );
    expect(problems).toContain(
      "the comparison window does not end after it starts",
    );
  });
});

describe("checkCapture windows", () => {
  it("requires the baseline before the intervention and the comparison window after it", () => {
    expect(
      checkCapture(
        handoff({
          goal: goal({
            baseline: {
              value: 0.62,
              unit: "share",
              window: { fromMs: 10 * HOUR, toMs: 120 * HOUR },
            },
          }),
        }),
      ).problems,
    ).toContain("the baseline window does not end before the intervention");
    expect(
      checkCapture(
        handoff({
          goal: goal({
            comparisonWindow: { fromMs: 90 * HOUR, toMs: 300 * HOUR },
          }),
        }),
      ).problems,
    ).toContain("the comparison window does not start after the intervention");
    expect(
      checkCapture(
        handoff({
          goal: goal({
            baseline: {
              value: 0.62,
              unit: "share",
              window: { fromMs: 10 * HOUR, toMs: 100 * HOUR },
            },
          }),
        }),
      ).problems,
    ).toContain("the baseline window does not end before the intervention");
    expect(
      checkCapture(
        handoff({
          goal: goal({
            comparisonWindow: { fromMs: 100 * HOUR, toMs: 300 * HOUR },
          }),
        }),
      ).problems,
    ).toContain("the comparison window does not start after the intervention");
  });

  it("requires a due date and conditions for reconsidering the decision", () => {
    expect(
      checkCapture(handoff({ goal: goal({ dueDateMs: 200 * HOUR }) })).problems,
    ).toContain("the due date is before the comparison window ends");
    expect(
      checkCapture(handoff({ goal: goal({ reconsider: [] }) })).problems,
    ).toContain(
      "the delivery goal has no conditions for reconsidering the decision",
    );
  });
});

describe("checkCapture no-check reason", () => {
  it("accepts a stated reason that no outcome check is owed", () => {
    expect(
      checkCapture({
        intervention,
        noCheckOwed: { reason: "internal refactor with no observable effect" },
      }),
    ).toEqual({
      valid: true,
      problems: [],
      owed: false,
      reason: "internal refactor with no observable effect",
    });
  });

  it("refuses an empty reason, both forms, or neither", () => {
    expect(
      checkCapture({
        intervention,
        noCheckOwed: { reason: "  " },
      }).problems,
    ).toContain("the reason no outcome check is owed is empty");
    expect(
      checkCapture({
        intervention,
        goal: goal(),
        noCheckOwed: { reason: "no signal" },
      }).problems,
    ).toContain("the handoff has both a goal and a no-check reason");
    expect(checkCapture({ intervention }).problems).toContain(
      "the handoff has neither a goal nor a reason no outcome check is owed",
    );
  });
});

describe("checkCapture intervention identity", () => {
  it("requires the intervention identity", () => {
    expect(
      checkCapture({
        intervention: { repository: "", change: " ", atMs: 100 * HOUR },
        goal: goal(),
      }).problems,
    ).toContain("the intervention names no repository");
  });
});

describe("linkIntervention", () => {
  it("links an intervention once and returns the same record on replay", () => {
    expect(outcomeRecordKey(intervention)).toBe("example/app#pr#42");
    const first = linkIntervention([], intervention);
    expect(first.created).toBe(true);
    expect(first.key).toBe("example/app#pr#42");
    expect(first.records).toHaveLength(1);
    const replay = linkIntervention(first.records, { ...intervention });
    expect(replay.created).toBe(false);
    expect(replay.key).toBe(first.key);
    expect(replay.records).toHaveLength(1);
  });

  it("keys two identities that differ only in where `#` sits apart", () => {
    expect(
      outcomeRecordKey({ ...intervention, repository: "a#b", change: "c" }),
    ).not.toBe(
      outcomeRecordKey({ ...intervention, repository: "a", change: "b#c" }),
    );
  });

  it("keeps a separate record for another change", () => {
    const first = linkIntervention([], intervention);
    const second = linkIntervention(first.records, {
      ...intervention,
      change: "pr#43",
    });
    expect(second.created).toBe(true);
    expect(second.records).toHaveLength(2);
  });
});
