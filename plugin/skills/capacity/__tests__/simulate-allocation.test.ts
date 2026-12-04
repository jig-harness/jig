/**
 * Allocation that does not depend on the order of the mix, lines with no
 * accounts, a bottleneck among the plans the short tier competes for, and
 * the figures said when some usage was not read.
 */
import { describe, expect, it } from "bun:test";
import {
  allocate,
  bottleneckText,
  linesOf,
  multiplierText,
  type Scenario,
  simulate,
} from "../scripts/lib/simulate.ts";
import { testCatalog, weekSnapshot } from "./snapshot-fixture.ts";

const scenario = (fields: Partial<Scenario>): Scenario => ({
  devMultiplier: 1,
  mix: [],
  budget: null,
  budgetCurrency: "USD",
  persons: 1,
  ...fields,
});

/** Two equal flat lines of 100: one also covers mid, the other mechanical. */
function twoLines() {
  const catalog = testCatalog();
  const base = catalog.plans.find((p) => p.id === "flat-all");
  if (base === undefined) throw new Error("fixture");
  catalog.plans = [
    { ...base, id: "a", tiers: ["frontier", "mid"], weeklyTokens: 100 },
    { ...base, id: "b", tiers: ["frontier", "mechanical"], weeklyTokens: 100 },
  ];
  return catalog;
}

describe("allocation across tiers", () => {
  const demand = { frontier: 100, mid: 100, mechanical: 0, unclassified: 0 };

  it("moves an earlier tier's work to make room, whatever the order of the mix", () => {
    for (const order of [
      ["a", "b"],
      ["b", "a"],
    ]) {
      const lines = linesOf(
        twoLines(),
        order.map((plan) => ({ plan, count: 1 })),
      );
      expect(allocate(lines, demand).tiers.map((t) => t.deficit)).toEqual([
        0, 0, 0, 0,
      ]);
    }
  });

  it("serves, charges and warns nothing for a line with no accounts", () => {
    const result = simulate(
      weekSnapshot(),
      testCatalog(),
      scenario({
        mix: testCatalog().plans.map((p) => ({ plan: p.id, count: 0 })),
      }),
    );
    expect(result.lines.map((l) => [l.used, l.monthlyCost])).toEqual(
      result.lines.map(() => [0, 0]),
    );
    expect(result.warnings).toEqual([]);
  });

  it("blames only the plans the short tier competes for", () => {
    const catalog = twoLines();
    const [a, b] = catalog.plans;
    if (a === undefined || b === undefined) throw new Error("fixture");
    a.tiers = ["mechanical"];
    a.weeklyTokens = 50;
    b.tiers = ["frontier"];
    b.weeklyTokens = 150;
    const result = simulate(
      weekSnapshot(),
      catalog,
      scenario({
        mix: [
          { plan: "a", count: 1 },
          { plan: "b", count: 1 },
        ],
      }),
    );
    // Mid is covered by neither: no pool, though the mechanical line is full.
    expect(result.bottleneck?.pool).toEqual([]);
    expect(result.bottleneck?.tier).toBe("mid");
  });
});

describe("the headline when some usage was not read", () => {
  const base = { maxSustainable: 1.5, unsized: [], usagePartial: true };

  it("gives the multiplier as a ceiling, or unknown where it can move either way", () => {
    expect(multiplierText(base)).toBe("at most 1.50×");
    expect(multiplierText({ ...base, maxSustainable: 10 })).toBe("unknown");
    expect(multiplierText({ ...base, unsized: ["x"] })).toBe("unknown");
    expect(bottleneckText({ ...base, bottleneck: null })).toBe(
      "unknown: some usage was not read",
    );
  });

  it("is set from an account whose sessions were not read", () => {
    const snapshot = weekSnapshot();
    const account = snapshot.accounts[0];
    if (account === undefined) throw new Error("fixture");
    account.telemetryGap = "not-supplied";
    expect(simulate(snapshot, testCatalog(), scenario({})).usagePartial).toBe(
      true,
    );
  });
});
