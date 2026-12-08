/**
 * The simulator's arithmetic: coupled and fixed stages under the
 * development multiplier, tier-matched surplus and deficit, the largest
 * multiplier a mix sustains and its bottleneck, and the guardrails (budget,
 * seat limits and vendor terms, a single point of failure, a model's trap
 * on a plan).
 */
import { describe, expect, it } from "bun:test";
import {
  type Scenario,
  demandAt,
  estimatedWeeklyTokens,
  simulate,
  snapshotGaps,
  startingMix,
  weeklyDemand,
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

const run = (fields: Partial<Scenario>) =>
  simulate(weekSnapshot(), testCatalog(), scenario(fields));

const kinds = (fields: Partial<Scenario>) =>
  run(fields).warnings.map((w) => w.kind);

describe("demand under the development multiplier", () => {
  it("scales the stages a pickup brings and holds steward and interactive work", () => {
    const doubled = demandAt(weeklyDemand(weekSnapshot()), 2);
    const by = Object.fromEntries(doubled.map((d) => [d.stage, d.byTier]));
    expect(by.pickup?.frontier).toBe(200);
    expect(by.rearm?.mid).toBe(400);
    expect(by.followup?.mechanical).toBe(100);
    expect(by.takeover?.unclassified).toBe(20);
    expect(by["ai-review:base"]?.mid).toBe(200);
    expect(by.steward?.frontier).toBe(40);
    expect(by.interactive?.mid).toBe(60);
  });

  it("turns the window's tokens into a week's", () => {
    const snapshot = weekSnapshot();
    snapshot.window.days = 14;
    const demand = weeklyDemand(snapshot);
    expect(demand.find((d) => d.stage === "pickup")?.byTier.frontier).toBe(50);
  });
});

describe("tier-matched serving", () => {
  it("serves each tier from the plans that cover it, and reports what is left", () => {
    const result = run({
      mix: [
        { plan: "flat-all", count: 1 },
        { plan: "flat-mid", count: 1 },
      ],
    });
    expect(result.tiers).toEqual([
      { tier: "frontier", demand: 140, served: 140, deficit: 0, surplus: 110 },
      { tier: "mid", demand: 360, served: 360, deficit: 0, surplus: 140 },
      { tier: "mechanical", demand: 50, served: 50, deficit: 0, surplus: 110 },
      {
        tier: "unclassified",
        demand: 10,
        served: 10,
        deficit: 0,
        surplus: 140,
      },
    ]);
    expect(result.lines.map((l) => l.used)).toEqual([190, 370]);
  });

  it("leaves a tier no plan covers in deficit, however much another tier has spare", () => {
    const result = run({ mix: [{ plan: "flat-mid", count: 1 }] });
    const deficits = Object.fromEntries(
      result.tiers.map((t) => [t.tier, t.deficit]),
    );
    expect(deficits).toEqual({
      frontier: 140,
      mid: 0,
      mechanical: 50,
      unclassified: 0,
    });
    expect(result.maxSustainable).toBe(0);
    // No plan runs out: the frontier tier has none to run out.
    expect(result.bottleneck).toEqual({
      pool: [],
      tier: "frontier",
      stage: "steward",
    });
  });

  it("finds the largest multiplier the mix sustains and the tier that runs short above it", () => {
    const result = run({
      mix: [
        { plan: "flat-all", count: 1 },
        { plan: "flat-mid", count: 1 },
      ],
    });
    // 460 a multiplier plus 100 held fits 700 up to 1.304.
    expect(result.maxSustainable).toBe(1.3);
    expect(result.bottleneck).toEqual({
      pool: ["Vendor flat-all", "Vendor flat-mid"],
      tier: "mid",
      stage: "rearm",
    });
    const more = run({
      mix: [
        { plan: "flat-all", count: 3 },
        { plan: "flat-mid", count: 2 },
      ],
    });
    expect(more.maxSustainable).toBeGreaterThan(2.5);
  });

  it("names the plans that run out and the work filling most of them, not the tier served last", () => {
    // One plan serves every tier; mid work fills most of it, mechanical work least.
    const result = run({ mix: [{ plan: "flat-all", count: 1 }] });
    expect(result.bottleneck).toEqual({
      pool: ["Vendor flat-all"],
      tier: "mid",
      stage: "rearm",
    });
  });

  it("reports the largest sustainable multiplier to the hundredth, never one below", () => {
    const deficit = (fields: Partial<Scenario>) =>
      run(fields).tiers.some((t) => t.deficit > Math.max(1, t.demand * 1e-6));
    for (let weekly = 300; weekly <= 420; weekly += 1) {
      const mix = [
        { plan: "flat-all", count: 1, weeklyTokens: weekly },
        { plan: "flat-mid", count: 1 },
      ];
      const max = run({ mix }).maxSustainable;
      expect(deficit({ mix, devMultiplier: max })).toBe(false);
      expect(
        deficit({ mix, devMultiplier: Math.round(max * 100 + 1) / 100 }),
      ).toBe(true);
    }
  });

  it("names a bottleneck whenever the mix sustains less than the most it tries", () => {
    for (let weekly = 300; weekly <= 420; weekly += 1) {
      const result = run({
        mix: [
          { plan: "flat-all", count: 1, weeklyTokens: weekly },
          { plan: "flat-mid", count: 1 },
        ],
      });
      expect(result.maxSustainable).toBeLessThan(10);
      expect(result.bottleneck).not.toBeNull();
    }
  });

  it("serves without a cap on a per-token plan, priced at the report's token mix", () => {
    const result = run({
      budgetCurrency: "EUR",
      mix: [{ plan: "token-glm", count: 1 }],
    });
    expect(result.tiers.find((t) => t.tier === "unclassified")).toMatchObject({
      served: 10,
      surplus: null,
    });
    // Every token in the fixture is uncached input, at 1 EUR a million, for 30/7 weeks.
    expect(result.lines[0]?.monthlyCost).toBeCloseTo((10 * 30) / 7 / 1e6, 12);
    expect(result.lines[0]?.currency).toBe("EUR");
  });

  it("says a line of unknown weekly tokens serves nothing, and the result is incomplete", () => {
    const result = run({ mix: [{ plan: "flat-unknown", count: 1 }] });
    expect(result.complete).toBe(false);
    expect(result.tiers[0]?.served).toBe(0);
    expect(
      result.warnings.some(
        (w) => w.kind === "unknown" && w.text.includes("Weekly tokens unknown"),
      ),
    ).toBe(true);
  });
});

describe("guardrails", () => {
  it("warns when the mix costs more than the budget, and prices it", () => {
    const mix = [
      { plan: "flat-all", count: 2 },
      { plan: "flat-mid", count: 1 },
    ];
    expect(run({ mix, budget: 300 }).monthlyCost).toBe(250);
    expect(kinds({ mix, budget: 300, persons: 2 })).not.toContain("budget");
    expect(kinds({ mix, budget: 200 })).toContain("budget");
  });

  it("warns past a plan's seat limit per person and shows its terms past their count, with the vendor page", () => {
    const two = run({ mix: [{ plan: "flat-all", count: 2 }] });
    const seat = two.warnings.find((w) => w.kind === "seat-limit");
    expect(seat?.sources[0]?.url).toBe("https://vendor.example/pricing");
    expect(two.warnings.find((w) => w.kind === "constraint")?.text).toContain(
      "One account per person.",
    );
    expect(
      kinds({ mix: [{ plan: "flat-all", count: 2 }], persons: 2 }),
    ).not.toContain("seat-limit");
    expect(kinds({ mix: [{ plan: "flat-all", count: 1 }] })).not.toContain(
      "constraint",
    );
  });

  it("warns when one account holds most of a tier's capacity", () => {
    const spof = run({
      mix: [
        { plan: "flat-all", count: 1 },
        { plan: "flat-mid", count: 1 },
      ],
    }).warnings.filter((w) => w.kind === "spof");
    // flat-all alone covers frontier and mechanical; flat-mid holds 400 of mid's 700.
    expect(spof.map((w) => w.text.match(/the (\w+) tier/)?.[1])).toEqual([
      "frontier",
      "mid",
      "mechanical",
    ]);
    expect(kinds({ mix: [{ plan: "flat-all", count: 2 }] })).not.toContain(
      "spof",
    );
  });

  it("warns of a catalog's trap for a model the report ran when the mix holds its plan", () => {
    const trap = run({ mix: [{ plan: "token-glm", count: 1 }] }).warnings.find(
      (w) => w.kind === "trap",
    );
    expect(trap?.text).toBe("GLM per token bills cache reads.");
    expect(trap?.sources).toHaveLength(1);
    expect(kinds({ mix: [{ plan: "flat-all", count: 1 }] })).not.toContain(
      "trap",
    );
    const without = weekSnapshot();
    without.stages = without.stages.filter((s) => s.stage !== "takeover");
    const quiet = simulate(
      without,
      testCatalog(),
      scenario({ mix: [{ plan: "token-glm", count: 1 }] }),
    );
    expect(quiet.warnings.map((w) => w.kind)).not.toContain("trap");
  });
});

describe("the starting mix", () => {
  it("estimates weekly tokens from the spend since the weekly window opened, not the report's average", () => {
    const [alpha, beta] = weekSnapshot().accounts;
    if (alpha === undefined || beta === undefined) throw new Error("fixture");
    // 700 spent in the window at 50% used.
    expect(estimatedWeeklyTokens(alpha)).toBe(1_400);
    // The report's own total does not enter it.
    expect(
      estimatedWeeklyTokens({
        ...alpha,
        tokens: { ...alpha.tokens, uncached: 70_000 },
      }),
    ).toBe(1_400);
    expect(estimatedWeeklyTokens(beta)).toBeNull();
    // Nothing spent here, whatever share the reading says is used: no estimate of zero.
    const spent = alpha.quota.spentInWindow;
    if (spent === null) throw new Error("fixture");
    expect(
      estimatedWeeklyTokens({
        ...alpha,
        quota: { ...alpha.quota, spentInWindow: { ...spent, tokens: 0 } },
      }),
    ).toBeNull();
    const stale = {
      ...alpha,
      quota: {
        ...alpha.quota,
        spentInWindow: null,
        spendGap: "stale" as const,
      },
    };
    expect(estimatedWeeklyTokens(stale)).toBeNull();
    const reading = alpha.quota.reading;
    if (reading === null) throw new Error("fixture");
    const little = {
      ...alpha,
      quota: {
        ...alpha.quota,
        reading: {
          ...reading,
          windows: reading.windows.map((w) => ({ ...w, usedPercent: 4 })),
        },
      },
    };
    expect(estimatedWeeklyTokens(little)).toBeNull();
  });

  it("puts each account on the plan the catalog names, and never lets an estimate replace a plan's weekly tokens", () => {
    const catalog = testCatalog();
    catalog.accounts = { alpha: "flat-all", beta: "flat-unknown" };
    expect(startingMix(weekSnapshot(), catalog)).toEqual([
      { plan: "flat-all", count: 1 },
      { plan: "flat-unknown", count: 1, weeklyTokens: null },
    ]);
    expect(startingMix(weekSnapshot(), testCatalog())).toEqual([
      {
        plan: "account:alpha",
        count: 1,
        weeklyTokens: 1_400,
        atLeast: true,
      },
      { plan: "flat-all", count: 1 },
    ]);
  });
});

describe("a plan whose weekly tokens are unknown", () => {
  it("marks the multiplier a lower bound and the deficits open where that plan could serve them", () => {
    const result = run({
      mix: [
        { plan: "flat-mid", count: 1 },
        { plan: "flat-unknown", count: 1 },
      ],
    });
    // The known plan alone serves no frontier work at all.
    expect(result.maxSustainable).toBe(0);
    expect(result.openTiers).toEqual(["frontier", "mechanical"]);
    expect(result.unsized).toEqual(["Vendor flat-unknown"]);
  });

  it("states a shortfall as it is where the unknown plan could not serve it", () => {
    const catalog = testCatalog();
    const unknown = catalog.plans.find((p) => p.id === "flat-unknown");
    if (unknown === undefined) throw new Error("fixture");
    unknown.tiers = ["mid"];
    const result = simulate(
      weekSnapshot(),
      catalog,
      scenario({ mix: [{ plan: "flat-unknown", count: 1 }] }),
    );
    // Frontier is short whatever the unknown plan serves.
    expect(result.maxSustainable).toBe(0);
    expect(result.unsized).toEqual([]);
    expect(result.openTiers).toEqual(["mid", "unclassified"]);
  });
});

describe("weekly tokens that are only a floor", () => {
  const floor = () => {
    const snapshot = weekSnapshot();
    const quota = snapshot.accounts[0]?.quota;
    if (!quota?.spentInWindow) throw new Error("fixture");
    quota.spentInWindow.complete = false;
    return snapshot;
  };

  it("keeps the estimate and marks the line a floor, never a firm capacity", () => {
    const [line] = startingMix(floor(), testCatalog());
    expect(line).toEqual({
      plan: "account:alpha",
      count: 1,
      weeklyTokens: 1_400,
      atLeast: true,
    });
    const result = simulate(
      floor(),
      testCatalog(),
      scenario({
        mix: [{ plan: "flat-all", count: 1, weeklyTokens: 300, atLeast: true }],
      }),
    );
    expect(result.unsized).toEqual(["Vendor flat-all"]);
    expect(result.openTiers.length).toBeGreaterThan(0);
    expect(result.roomTiers).toContain("frontier");
    expect(result.complete).toBe(false);
    expect(result.warnings.map((w) => w.text).join(" ")).toContain("at least");
  });

  it("asks nothing of a line with no accounts", () => {
    const result = run({
      mix: [
        { plan: "flat-mid", count: 1 },
        { plan: "flat-unknown", count: 0 },
      ],
    });
    expect(result.unsized).toEqual([]);
    expect(result.openTiers).toEqual([]);
    expect(result.roomTiers).toEqual([]);
  });
});

describe("a report that did not read whole", () => {
  it("says what it left out and marks the results partial", () => {
    const snapshot = weekSnapshot();
    expect(snapshotGaps(snapshot)).toEqual([]);
    snapshot.unread.receipts = 2;
    snapshot.unread.sessionFiles = 1;
    (
      snapshot.stages[0] as { launchesWithoutUsage: number }
    ).launchesWithoutUsage = 3;
    (snapshot.accounts[1] as { telemetryGap: string | null }).telemetryGap =
      "truncated";
    const gaps = snapshotGaps(snapshot);
    expect(gaps).toHaveLength(4);
    expect(gaps.join(" ")).toContain("2 tick receipts");
    const result = simulate(
      snapshot,
      testCatalog(),
      scenario({ mix: [{ plan: "flat-all", count: 3, weeklyTokens: 10_000 }] }),
    );
    expect(result.gaps).toEqual(gaps);
    expect(result.complete).toBe(false);
  });

  it("says a trap whose pattern does not compile is unknown, never silent", () => {
    const catalog = testCatalog();
    (catalog.traps[0] as { model: string }).model = "(";
    const warnings = simulate(
      weekSnapshot(),
      catalog,
      scenario({ mix: [{ plan: "token-glm", count: 1 }] }),
    ).warnings;
    expect(
      warnings.some((w) => w.kind === "unknown" && w.text.includes("glm-trap")),
    ).toBe(true);
  });
});
