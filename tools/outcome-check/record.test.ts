/**
 * Reading a handoff record: a complete JSON record becomes the typed
 * handoff, a no-check record needs no goal, and malformed input names the
 * field and what it expected.
 */
import { describe, expect, it } from "bun:test";
import { parseMs } from "../../plugin/shared/time.ts";
import { parseHandoff } from "./record.ts";

const raw = {
  version: 1,
  intervention: {
    repository: "example/app",
    change: "pr#42",
    at: "2026-11-01T00:00:00Z",
  },
  goal: {
    effect: "Task completion rises",
    scope: "checkout",
    baseline: {
      value: 0.62,
      unit: "share",
      window: {
        from: "2026-10-01T00:00:00Z",
        to: "2026-10-31T00:00:00Z",
      },
    },
    direction: "increase",
    regressionTolerance: 0.02,
    comparisonWindow: {
      from: "2026-11-05T00:00:00Z",
      to: "2026-12-05T00:00:00Z",
    },
    owner: "example/checkout-team",
    dueDate: "2026-12-10T00:00:00Z",
    reconsider: ["the baseline changes"],
  },
  admission: {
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
  },
  delivery: { passed: true, evidence: ["gates", "live verification"] },
  observations: [
    {
      at: "2026-11-20T00:00:00Z",
      value: 0.67,
      source: "live",
      finding: "f-1",
      recurrence: true,
    },
  ],
  findings: [{ id: "f-1", status: "closed" }],
  review: {
    reviewer: "independent-reviewer",
    teams: ["example/product-review"],
    evidence: ["outcome record", "comparison window"],
  },
};

describe("parseHandoff", () => {
  it("parses a full handoff record", () => {
    const handoff = parseHandoff(raw);
    expect(handoff.intervention.atMs).toBe(parseMs("2026-11-01T00:00:00Z"));
    expect(handoff.goal?.baseline.value).toBe(0.62);
    expect(handoff.admission?.baseline.completedWork).toBe(40);
    expect(handoff.delivery?.passed).toBe(true);
    expect(handoff.observations?.[0]?.source).toBe("live");
    expect(handoff.observations?.[0]?.recurrence).toBe(true);
    expect(handoff.findings?.[0]?.status).toBe("closed");
    expect(handoff.review?.reviewer).toBe("independent-reviewer");
    expect(handoff.review?.teams).toEqual(["example/product-review"]);
  });

  it("parses a record that states no outcome check is owed", () => {
    const handoff = parseHandoff({
      version: 1,
      intervention: raw.intervention,
      noCheckOwed: { reason: "internal refactor with no observable effect" },
    });
    expect(handoff.goal).toBeUndefined();
    expect(handoff.noCheckOwed?.reason).toBe(
      "internal refactor with no observable effect",
    );
  });
});

describe("parseHandoff refusals", () => {
  it("refuses a malformed version, instant, direction, source or status", () => {
    expect(() => parseHandoff({ ...raw, version: 2 })).toThrow(
      "version must be 1",
    );
    expect(() =>
      parseHandoff({
        ...raw,
        intervention: { ...raw.intervention, at: "yesterday" },
      }),
    ).toThrow("intervention.at is not an instant");
    expect(() =>
      parseHandoff({
        ...raw,
        goal: { ...raw.goal, direction: "flat" },
      }),
    ).toThrow("goal.direction must be increase or decrease");
    expect(() =>
      parseHandoff({
        ...raw,
        observations: [{ ...raw.observations[0], source: "guess" }],
      }),
    ).toThrow("observations[0].source must be live or historical-replay");
    expect(() =>
      parseHandoff({
        ...raw,
        findings: [{ ...raw.findings[0], status: "maybe" }],
      }),
    ).toThrow("findings[0].status must be open or closed");
    expect(() =>
      parseHandoff({
        ...raw,
        review: { ...raw.review, teams: [123] },
      }),
    ).toThrow("review.teams[0] must be a string");
  });

  it.each(["", "  ", "@@", " @@  "])(
    "rejects a team without a name (%j) at its indexed path",
    (team) => {
      expect(() =>
        parseHandoff({
          ...raw,
          review: { ...raw.review, teams: [...raw.review.teams, team] },
        }),
      ).toThrow("review.teams[1] must name a team");
    },
  );

  it("refuses a numeric instant that no date can render", () => {
    expect(() =>
      parseHandoff({
        ...raw,
        intervention: { ...raw.intervention, at: 9e15 },
      }),
    ).toThrow("intervention.at is not an instant");
  });

  it("accepts a numeric instant and a missing admission measure as null", () => {
    const handoff = parseHandoff({
      ...raw,
      intervention: { ...raw.intervention, at: 1793491200000 },
      admission: {
        baseline: {
          ...raw.admission.baseline,
          completedWork: null,
        },
        followUp: raw.admission.followUp,
      },
    });
    expect(handoff.intervention.atMs).toBe(1793491200000);
    expect(handoff.admission?.baseline.completedWork).toBeNull();
  });
});
