import { describe, expect, test } from "bun:test";
import {
  compareIds,
  DEFAULT_WEIGHTS,
  laneShares,
  type RankCandidate,
  rankItems,
  weightedWalk,
} from "../ranking.ts";
import type { RankingPolicy, WeekCharge, WeightedLane } from "../types.ts";

function candidate(
  id: string,
  overrides: Partial<RankCandidate> = {},
): RankCandidate {
  return {
    workId: `acme/app#${id}`,
    repo: "acme/app",
    itemId: id,
    ...overrides,
  };
}

function policy(overrides: Partial<RankingPolicy> = {}): RankingPolicy {
  return {
    enforce: true,
    weights: DEFAULT_WEIGHTS,
    week: { d0: 0, charges: [] },
    epochs: { startN: {} },
    ...overrides,
  };
}

describe("priority lane ranking", () => {
  test("places urgent then bug-high ahead of weighted lanes without counting them in N", () => {
    const result = rankItems(
      [
        candidate("3", { lane: "core", priority: 2 }),
        candidate("2", { lane: "bug-high", priority: 2, labels: ["bug"] }),
        candidate("1", { lane: "urgent", priority: 1 }),
        candidate("4", { lane: "tactical", priority: 2 }),
      ],
      policy(),
    );
    expect(result.ordered.map((r) => r.workId)).toEqual([
      "acme/app#1",
      "acme/app#2",
      "acme/app#3",
      "acme/app#4",
    ]);
    expect(result.ordered[0]?.lane).toBe("urgent");
    expect(result.ordered[1]?.lane).toBe("bug-high");
    expect(result.ordered[2]?.reason).toContain("N 0");
  });

  test("honors peripheral floor debt when owed >= 1 and lends when peripheral is empty", () => {
    const withPeripheral = rankItems(
      [
        candidate("1", { lane: "core" }),
        candidate("2", { lane: "peripheral" }),
      ],
      policy({
        week: { d0: 0.9, charges: [] },
      }),
    );
    // d0 (0.9) + peripheral share (0.1) = 1.0 -> peripheral takes first slot.
    expect(withPeripheral.ordered.map((r) => r.workId)).toEqual([
      "acme/app#2",
      "acme/app#1",
    ]);
    expect(withPeripheral.ordered[0]?.reason).toContain("owed a whole start");

    const withoutPeripheral = rankItems(
      [candidate("1", { lane: "core" }), candidate("2", { lane: "tactical" })],
      policy({
        week: { d0: 1.0, charges: [] },
      }),
    );
    expect(withoutPeripheral.ordered[0]?.workId).toBe("acme/app#1");
    expect(withoutPeripheral.ordered[0]?.reason).toContain("lent");
  });

  test("interleaves weighted lanes by largest deficit and respects lane epochs", () => {
    // 50/25/10/15 shares: starting from N=0 -> core (0.5), tactical (0.25), core (0.5), bug-other (0.15) ...
    const items = [
      candidate("c1", { lane: "core" }),
      candidate("c2", { lane: "core" }),
      candidate("t1", { lane: "tactical" }),
      candidate("b1", { lane: "bug-other" }),
      candidate("p1", { lane: "peripheral" }),
    ];
    const result = rankItems(items, policy());
    expect(result.ordered.map((r) => r.lane)).toEqual([
      "core",
      "tactical",
      "core",
      "bug-other",
      "peripheral",
    ]);

    // With an epoch reset at N=4 after 4 prior core charges, tactical starts fresh at N=4.
    const withEpoch = rankItems(
      [
        candidate("c1", { lane: "core" }),
        candidate("t1", { lane: "tactical" }),
      ],
      policy({
        week: {
          d0: 0,
          charges: Array.from({ length: 4 }, (_, i) => ({
            claimId: `claim-${i}`,
            lane: "core" as const,
            objective: null,
            peripheralShare: 0.1,
            atMs: 1_000 + i,
          })),
        },
        epochs: { startN: { tactical: 4 } },
      }),
    );
    // Core deficit = 0.5*(4-0+1)-4 = -1.5; tactical deficit = 0.25*(4-4+1)-0 = 0.25 -> tactical wins.
    expect(withEpoch.ordered[0]?.workId).toBe("acme/app#t1");
  });

  test("distributes starts across objectives inside a lane using explicit and residual shares", () => {
    const result = rankItems(
      [
        candidate("a1", {
          lane: "core",
          objectiveId: "obj-a",
          objectiveIndex: 0,
        }),
        candidate("a2", {
          lane: "core",
          objectiveId: "obj-a",
          objectiveIndex: 0,
        }),
        candidate("b1", {
          lane: "core",
          objectiveId: "obj-b",
          objectiveIndex: 1,
        }),
      ],
      policy({
        objectives: [
          { id: "obj-a", lane: "core", share: 0.6 },
          { id: "obj-b", lane: "core" }, // residual 0.4
        ],
      }),
    );
    // n=0: obj-a 0.6 vs obj-b 0.4 -> obj-a
    // n=1: obj-a 0.6*2 - 1 = 0.2 vs obj-b 0.4*2 - 0 = 0.8 -> obj-b
    // n=2: obj-a remaining -> obj-a
    expect(result.ordered.map((r) => r.workId)).toEqual([
      "acme/app#a1",
      "acme/app#b1",
      "acme/app#a2",
    ]);
  });

  test("withholds items in paused lanes (weight 0 or null) and respects unallocated policy", () => {
    const result = rankItems(
      [
        candidate("1", { lane: "core" }),
        candidate("2", { lane: "tactical" }),
        candidate("3", { lane: "peripheral" }),
        candidate("4", { lane: "unallocated", priority: 3 }),
      ],
      policy({
        weights: { core: 50, tactical: 0, peripheral: null, "bug-other": 15 },
        unallocatedPolicy: "hold",
      }),
    );
    expect(result.ordered.map((r) => r.workId)).toEqual(["acme/app#1"]);
    expect(result.pausedLanes.has("tactical")).toBe(true);
    expect(result.pausedLanes.has("peripheral")).toBe(true);
    expect(result.withheld).toEqual([
      expect.objectContaining({
        workId: "acme/app#2",
        code: "lane-paused",
        lane: "tactical",
      }),
      expect.objectContaining({
        workId: "acme/app#3",
        code: "lane-paused",
        lane: "peripheral",
      }),
      expect.objectContaining({
        workId: "acme/app#4",
        code: "unallocated-held",
      }),
    ]);
  });

  test("an unallocated hold does not keep dispatched work waiting", () => {
    const result = rankItems(
      [
        candidate("1", { lane: "unallocated", dispatched: true }),
        candidate("2", { lane: "unallocated" }),
      ],
      policy({ unallocatedPolicy: "hold" }),
    );
    expect(result.ordered.map((r) => r.workId)).toEqual(["acme/app#1"]);
    expect(result.withheld.map((w) => w.workId)).toEqual(["acme/app#2"]);
  });

  test("weightedWalk accounts for multi-member batch charges", () => {
    const queues = new Map<
      WeightedLane,
      Array<{ id: string; count: number; objectiveId?: string }>
    >([
      [
        "core",
        [
          { id: "core-batch-3", count: 3 },
          { id: "core-solo", count: 1 },
        ],
      ],
      [
        "tactical",
        [
          { id: "tact-1", count: 1 },
          { id: "tact-2", count: 1 },
        ],
      ],
    ]);
    const walked = weightedWalk(
      queues,
      policy({
        weights: { core: 50, tactical: 50, peripheral: 0, "bug-other": 0 },
      }),
      (entry) => entry.count,
    );
    // Core batch of 3 charges 3 starts -> next two starts go to tactical before core-solo.
    expect(walked.map((e) => e.id)).toEqual([
      "core-batch-3",
      "tact-1",
      "tact-2",
      "core-solo",
    ]);
    expect(
      laneShares({ core: 0, tactical: 0, peripheral: 0, "bug-other": 0 }),
    ).toEqual({
      core: 0,
      tactical: 0,
      peripheral: 0,
      "bug-other": 0,
    });
  });

  test("weightedWalk gives each objective its share, whichever repository its work is in", () => {
    const core = (id: string, objectiveId: string) => ({ id, objectiveId });
    // The repositories took turns, but the objectives have 75 and 25 per cent.
    const queues = new Map([
      [
        "core" as const,
        [
          core("a1", "a"),
          core("b1", "b"),
          core("a2", "a"),
          core("b2", "b"),
          core("a3", "a"),
          core("a4", "a"),
        ],
      ],
    ]);
    const objectives = [
      { id: "a", lane: "core" as const, share: 0.75 },
      { id: "b", lane: "core" as const, share: 0.25 },
    ];
    const walk = (charges: WeekCharge[]) =>
      weightedWalk(
        queues,
        policy({ objectives, week: { d0: 0, charges } }),
      ).map(({ id }) => id);
    expect(walk([])).toEqual(["a1", "a2", "b1", "a3", "a4", "b2"]);
    // What started before in this week counts too.
    const started = {
      claimId: "c",
      lane: "core" as const,
      objective: "a",
      peripheralShare: 0.1,
      atMs: 0,
    };
    expect(walk([started, started, started])[0]).toBe("b1");
  });

  test("clamps negative and non-finite lane weights to 0 (paused)", () => {
    const shares = laneShares({
      core: 50,
      tactical: -10,
      peripheral: Number.NaN,
      "bug-other": Number.POSITIVE_INFINITY,
    });
    expect(shares).toEqual({
      core: 1,
      tactical: 0,
      peripheral: 0,
      "bug-other": 0,
    });
    const ranked = rankItems(
      [
        candidate("1", { lane: "core" }),
        candidate("2", { lane: "tactical" }),
        candidate("3", { lane: "peripheral" }),
      ],
      policy({
        weights: {
          core: 50,
          tactical: -5,
          peripheral: Number.NaN,
          "bug-other": 0,
        },
      }),
    );
    expect(ranked.ordered.map((r) => r.workId)).toEqual(["acme/app#1"]);
    expect(ranked.pausedLanes.has("tactical")).toBe(true);
    expect(ranked.pausedLanes.has("peripheral")).toBe(true);
  });

  test("compareIds puts the older of two keys first", () => {
    expect(["KEY-100", "KEY-9", "KEY-20"].sort(compareIds)).toEqual([
      "KEY-9",
      "KEY-20",
      "KEY-100",
    ]);
  });

  test("compareIds defines a strict total order across mixed numeric and non-numeric IDs", () => {
    const ids = ["10a", "2", "10", "01", "1", "a2"];
    // Verify antisymmetry and transitivity across every triple.
    for (const a of ids) {
      for (const b of ids) {
        const ab = Math.sign(compareIds(a, b));
        const ba = Math.sign(compareIds(b, a));
        expect(ab + ba).toBe(0);
        for (const c of ids) {
          if (compareIds(a, b) < 0 && compareIds(b, c) < 0) {
            expect(compareIds(a, c)).toBeLessThan(0);
          }
        }
      }
    }
    expect([...ids].sort(compareIds)).toEqual([
      "01",
      "1",
      "2",
      "10",
      "10a",
      "a2",
    ]);
  });
});

describe("work in no objective that an owner holds", () => {
  test("only what carries a named label and the priority starts, and the reason names the way past", () => {
    const result = rankItems(
      [
        candidate("1", {
          lane: "unallocated",
          priority: 2,
          labels: ["safety"],
        }),
        candidate("2", {
          lane: "unallocated",
          priority: 3,
          labels: ["safety"],
        }),
        candidate("3", { lane: "unallocated", priority: 1, labels: ["docs"] }),
        candidate("4", { lane: "unallocated", labels: ["safety"] }),
        candidate("5", { lane: "core", priority: 4 }),
      ],
      policy({ unallocatedPolicy: { labels: ["safety"], priority: 2 } }),
    );
    expect(result.ordered.map((r) => r.workId)).toEqual([
      "acme/app#5",
      "acme/app#1",
    ]);
    expect(result.withheld.map((w) => w.workId)).toEqual([
      "acme/app#2",
      "acme/app#3",
      "acme/app#4",
    ]);
    expect(result.withheld[0]?.detail).toBe(
      "unallocated work starts here only with a label of safety and priority High or higher; a dispatch of the issue still starts it",
    );
  });

  test("the named label matches without regard to case", () => {
    const result = rankItems(
      [
        candidate("1", {
          lane: "unallocated",
          priority: 2,
          labels: ["SAFETY"],
        }),
        candidate("2", {
          lane: "unallocated",
          priority: 2,
          labels: ["docs"],
        }),
      ],
      policy({ unallocatedPolicy: { labels: ["safety"], priority: 2 } }),
    );
    expect(result.ordered.map((r) => r.workId)).toEqual(["acme/app#1"]);
    expect(result.withheld.map((w) => w.workId)).toEqual(["acme/app#2"]);
  });
});
