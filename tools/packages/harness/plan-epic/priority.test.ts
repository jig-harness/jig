/** The priority rule: critical path, off-path, overrides and blocker propagation. */

import { describe, expect, it } from "bun:test";
import { derivePriorities } from "../../../../packages/harness/src/skills/plan-epic/lib/priority.ts";

describe("derivePriorities (the priority rule)", () => {
  const w = (n: string) => ({ A: 4, B: 4, C: 1, D: 1 })[n] ?? 1;
  const edges = [{ from: "A", to: "B" }];

  it("critical path takes the epic priority; everything else one step below", () => {
    const d = derivePriorities({
      epicPriority: 2,
      nodes: ["A", "B", "C"],
      edges,
      weight: w,
      overrides: [],
    });
    expect([
      d.get("A")?.priority,
      d.get("B")?.priority,
      d.get("C")?.priority,
    ]).toEqual([2, 2, 3]);
  });

  it("never derives below Low", () => {
    const d = derivePriorities({
      epicPriority: 4,
      nodes: ["A", "C"],
      edges: [],
      weight: w,
      overrides: [],
    });
    expect(d.get("C")?.priority).toBe(4);
  });

  it("an override applies, but a blocker is raised to what it blocks even past an override", () => {
    const d = derivePriorities({
      epicPriority: 3,
      nodes: ["A", "B", "C", "D"],
      edges: [{ from: "C", to: "D" }],
      weight: w,
      overrides: [
        { issue: "D", priority: 1, reason: "customer deadline" },
        { issue: "C", priority: 4, reason: "nice to have" },
      ],
    });
    expect(d.get("D")).toEqual({
      priority: 1,
      reason: "override — customer deadline",
    });
    expect(d.get("C")?.priority).toBe(1);
    expect(d.get("C")?.reason).toContain("blocks D");
  });

  it("propagates through a chain, not just one hop", () => {
    const d = derivePriorities({
      epicPriority: 3,
      nodes: ["A", "B", "C"],
      edges: [
        { from: "A", to: "B" },
        { from: "B", to: "C" },
      ],
      weight: () => 1,
      overrides: [{ issue: "C", priority: 1, reason: "x" }],
    });
    expect([d.get("A")?.priority, d.get("B")?.priority]).toEqual([1, 1]);
  });

  it("refuses an epic without a priority", () => {
    expect(() =>
      derivePriorities({
        epicPriority: 0,
        nodes: ["A"],
        edges: [],
        weight: w,
        overrides: [],
      }),
    ).toThrow(/epic priority/);
  });
});
