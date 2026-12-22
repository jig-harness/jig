/** The precedence graph: cycles, bands, the size-weighted critical path. */

import { describe, expect, it } from "bun:test";
import {
  bands,
  criticalPath,
  DEFAULT_POINTS,
  findCycle,
  pointsOf,
  restrict,
  stronglyConnectedComponents,
} from "../../../../packages/harness/src/skills/plan-epic/lib/graph.ts";

describe("graph", () => {
  const nodes = ["A", "B", "C", "D"];
  it("weighs the size facet values 1, 2, 4, 8 and 16", () => {
    expect(["xs", "small", "medium", "large", "xl"].map(pointsOf)).toEqual([
      1, 2, 4, 8, 16,
    ]);
  });

  it("weighs a missing size as medium, and never reads an inherited Object.prototype key as a size", () => {
    expect(pointsOf(null)).toBe(DEFAULT_POINTS);
    expect(pointsOf("constructor")).toBe(DEFAULT_POINTS);
    expect(pointsOf("toString")).toBe(DEFAULT_POINTS);
    expect(pointsOf("enormous")).toBe(DEFAULT_POINTS);
  });
  it("finds a cycle and returns it closed", () => {
    const cyc = findCycle(nodes, [
      { from: "A", to: "B" },
      { from: "B", to: "C" },
      { from: "C", to: "A" },
    ]);
    expect(cyc).toEqual(["A", "B", "C", "A"]);
    expect(findCycle(nodes, [{ from: "A", to: "B" }])).toBeNull();
  });

  it("finds EVERY strongly-connected component, not just the first cycle", () => {
    // A↔B is one component; C↔D is a completely separate one. A DFS that
    // stops at the first cycle it meets (starting from A, lexically first)
    // would never look at C/D at all.
    const comps = stronglyConnectedComponents(nodes, [
      { from: "A", to: "B" },
      { from: "B", to: "A" },
      { from: "C", to: "D" },
      { from: "D", to: "C" },
    ]);
    expect(comps.map((c) => c.slice().sort())).toEqual(
      expect.arrayContaining([
        ["A", "B"],
        ["C", "D"],
      ]),
    );
    // A node with no cycle through it is its own trivial component — sort
    // the outer list too, since Tarjan completes components in discovery
    // order (B before A here), not in `nodes`' own order.
    expect(
      stronglyConnectedComponents(nodes, [{ from: "A", to: "B" }]).sort(
        (a, b) => (a[0] as string).localeCompare(b[0] as string),
      ),
    ).toEqual([["A"], ["B"], ["C"], ["D"]]);
  });

  it("bands by longest path, not by first predecessor", () => {
    // A→B→D and A→D: D belongs after B, not beside it.
    expect(
      bands(nodes, [
        { from: "A", to: "B" },
        { from: "B", to: "D" },
        { from: "A", to: "D" },
      ]),
    ).toEqual([["A", "C"], ["B"], ["D"]]);
  });

  it("critical path is size-weighted and breaks ties by identifier", () => {
    const w = (n: string) => ({ A: 1, B: 8, C: 1, D: 1 })[n] as number;
    expect(
      criticalPath(
        nodes,
        [
          { from: "A", to: "D" },
          { from: "B", to: "D" },
        ],
        w,
      ),
    ).toEqual({ path: ["B", "D"], weight: 9 });
    expect(criticalPath(["X", "Y"], [], () => 1).path).toEqual(["X"]);
  });
});

// ── priority rule ────────────────────────────────────────────────────────

describe("restrict", () => {
  it("drops self-edges, edges leaving the node set and repeats, in a stable order", () => {
    expect(
      restrict(
        ["B", "A", "C"],
        [
          { from: "B", to: "C" },
          { from: "A", to: "A" },
          { from: "A", to: "X" },
          { from: "A", to: "B" },
          { from: "A", to: "B" },
        ],
      ),
    ).toEqual([
      { from: "A", to: "B" },
      { from: "B", to: "C" },
    ]);
  });
});
