/**
 * The start limit's states over a queue: it holds once the queue is deep
 * and its oldest wait old enough (also when the oldest ages past the limit
 * inside a stretch), stays held until the queue drains to the resume depth,
 * and reads unknown wherever the rows are not observed and afterwards until
 * the queue decides it.
 */
import { describe, expect, it } from "bun:test";
import { type Rule, ruleProblem, ruleSpans } from "./rule.ts";
import { HOUR, T0 } from "./test-rows.ts";
import type { Segment } from "./timeline.ts";

const rule: Rule = { holdDepth: 4, holdAgeMs: 24 * HOUR, resumeDepth: 2 };

/** Consecutive segments, each `[hours long, depth, oldest began (hours from T0), observed]`. */
function series(parts: [number, number, number | null, boolean?][]): Segment[] {
  let at = T0;
  return parts.map(([hours, depth, oldest, observed]) => {
    const segment = {
      fromMs: at,
      toMs: at + hours * HOUR,
      depth,
      oldestMs: oldest === null ? null : T0 + oldest * HOUR,
      observed: observed ?? true,
    };
    at = segment.toMs;
    return segment;
  });
}

const states = (segments: Segment[], r = rule) =>
  ruleSpans(r, segments).map((s) => [(s.fromMs - T0) / HOUR, s.state]);

describe("ruleSpans", () => {
  it("holds when the oldest wait ages past the limit inside a stretch, and holds on above the resume depth", () => {
    expect(
      states(
        series([
          [1, 0, null],
          [40, 5, 1],
          [10, 3, 20],
          [5, 2, 30],
        ]),
      ),
    ).toEqual([
      [0, "clear"],
      [25, "hold"],
      [51, "clear"],
    ]);
  });

  it("does not hold a deep queue whose waits are young", () => {
    expect(
      states(
        series([
          [1, 0, null],
          [10, 9, 1],
        ]),
      ),
    ).toEqual([[0, "clear"]]);
  });

  it("holds on depth alone with no age limit", () => {
    expect(
      states(
        series([
          [1, 0, null],
          [2, 4, 1],
          [1, 2, 2],
        ]),
        { ...rule, holdAgeMs: 0 },
      ),
    ).toEqual([
      [0, "clear"],
      [1, "hold"],
      [3, "clear"],
    ]);
  });

  it("reads unknown where the rows are not observed and until the queue decides it", () => {
    expect(
      states(
        series([
          [1, 0, null],
          [2, 0, null, false],
          [3, 3, 2],
          [2, 1, 5],
        ]),
      ),
    ).toEqual([
      [0, "clear"],
      [1, "unknown"],
      [6, "clear"],
    ]);
  });

  it("starts unknown until the queue first decides it", () => {
    expect(
      states(
        series([
          [3, 3, 0],
          [30, 5, 0],
        ]),
      ),
    ).toEqual([
      [0, "unknown"],
      [24, "hold"],
    ]);
  });
});

describe("ruleProblem", () => {
  it("accepts a rule that can run and names what is wrong with one that cannot", () => {
    expect(ruleProblem(rule)).toBeNull();
    expect(ruleProblem({ ...rule, resumeDepth: 4 })).toContain(
      "below the hold depth",
    );
    expect(ruleProblem({ ...rule, holdDepth: 0, resumeDepth: 0 })).toContain(
      "at least 1",
    );
    expect(ruleProblem({ ...rule, holdDepth: 2.5 })).toContain("whole number");
    expect(ruleProblem({ ...rule, holdAgeMs: -1 })).toContain("hold age");
  });
});
