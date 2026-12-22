import { describe, expect, test } from "bun:test";
import {
  globProblem,
  globReachesDir,
  globsMeet,
  matchesGlob,
} from "../glob.ts";
import {
  advanceMemberWait,
  canonicalFootprint,
  combinedFootprint,
  combinedWait,
  createOverlapModel,
  DEFAULT_OVERLAP,
  evaluateFootprint,
  overlapTurns,
  reachesArea,
  roundChance,
  serialPickupHolds,
  walkOverlap,
} from "../overlap.ts";
import {
  type Footprint,
  type InFlightWork,
  type OverlapWait,
  UNKNOWN_FOOTPRINT,
} from "../types.ts";

function fp(
  files: readonly string[],
  dirs: readonly string[] = [],
  areas: readonly string[] = [],
): Footprint {
  return { known: true, files, dirs, areas };
}

function inFlight(
  ref: string,
  footprint: Footprint,
  overrides: Partial<InFlightWork> = {},
): InFlightWork {
  return {
    kind: "pull-request",
    ref,
    footprint,
    quiet: false,
    ...overrides,
  };
}

describe("portable glob matching", () => {
  test("matches wildcards, double-star, brace alternation, and fails closed on invalid globs", () => {
    expect(matchesGlob("packages/hub/src/a.ts", "packages/hub/**")).toBe(true);
    expect(matchesGlob("packages/hub/a.ts", "packages/hub/*.ts")).toBe(true);
    expect(matchesGlob("packages/hub/src/a.ts", "packages/hub/*.ts")).toBe(
      false,
    );
    expect(matchesGlob("src/a.ts", "src/*.{ts,tsx}")).toBe(true);
    expect(matchesGlob("src/a.js", "src/*.{ts,tsx}")).toBe(false);
    expect(matchesGlob("src/a.ts", "src/{unclosed")).toBe(false);
    expect(matchesGlob("src/a.ts", "src/[z-a].ts")).toBe(false);
    expect(globReachesDir("packages/hub/**", "packages/hub/src")).toBe(true);
    expect(globReachesDir("packages/app/**", "packages/hub/src")).toBe(false);
    expect(globsMeet("packages/hub/**", "packages/hub/src/*.ts")).toBe(true);
    expect(globsMeet("packages/app/**", "packages/hub/**")).toBe(false);
  });
});

describe("overlap evaluation and tiers", () => {
  const model = createOverlapModel({
    areaGlobs: {
      hub: ["packages/hub/**"],
      gates: ["scripts/**"],
    },
    fileRates: {
      "packages/hub/src/hot.ts": 0.8,
    },
    settings: {
      ignore: ["CHANGELOG.md"],
    },
  });

  test("computes exact roundChance for file matches and collapses coarse matches into one areaRate unit", () => {
    const work = [
      inFlight(
        "#10",
        fp(
          [
            "packages/hub/src/hot.ts",
            "packages/hub/src/other.ts",
            "CHANGELOG.md",
          ],
          ["scripts/"],
        ),
      ),
    ];
    const candidate = fp(
      ["packages/hub/src/hot.ts", "CHANGELOG.md"],
      [],
      ["gates"],
    );
    const ev = evaluateFootprint(candidate, work, model);
    // hot.ts (0.8) + coarse gates/scripts/ (0.2); CHANGELOG.md ignored.
    expect(ev.shares).toHaveLength(1);
    expect(ev.shares[0]?.units).toHaveLength(2);
    expect(ev.cost).toBeCloseTo(1 - (1 - 0.8) * (1 - 0.2), 9);
    expect(roundChance(ev.shares[0]?.units ?? [])).toBeCloseTo(0.84, 9);
  });

  test("enforces maxPerFile bound ignoring quiet pull requests for bound while keeping them in cost", () => {
    const boundModel = createOverlapModel({
      settings: { maxPerFile: 2, fileRate: 0.5 },
    });
    const file = "packages/hub/src/a.ts";
    const activeTwo = [inFlight("#1", fp([file])), inFlight("#2", fp([file]))];
    const overBound = evaluateFootprint(fp([file]), activeTwo, boundModel);
    expect(overBound.bound?.path).toBe(file);
    expect(overBound.boundPaths).toEqual([file]);

    const oneQuiet = [
      inFlight("#1", fp([file])),
      inFlight("#2", fp([file]), { quiet: true }),
    ];
    const withinBound = evaluateFootprint(fp([file]), oneQuiet, boundModel);
    expect(withinBound.bound).toBeNull();
    expect(withinBound.cost).toBeCloseTo(1.0, 9);
  });

  test("orders expedited -> promoted -> tier 1 -> tier 2 -> tier 3 and advances patience/promotion", () => {
    const t0 = 1_000_000;
    const tightModel = createOverlapModel({
      settings: {
        maxPerFile: 1,
        fileRate: 0.5,
        patienceMs: {
          urgent: 0,
          high: 10_000,
          medium: 20_000,
          low: 60_000,
          none: 60_000,
        },
        boundPatienceMs: 100_000,
        expedite: ["urgent"],
      },
    });
    const busy = [inFlight("#1", fp(["a.ts"]))];
    const candidates = [
      {
        workId: "over-bound",
        priority: "medium" as const,
        footprint: fp(["a.ts"]),
      },
      { workId: "promoted", priority: "low" as const, footprint: fp(["a.ts"]) },
      { workId: "clean", priority: "low" as const, footprint: fp(["b.ts"]) },
      {
        workId: "urgent",
        priority: "urgent" as const,
        footprint: fp(["a.ts"]),
      },
    ];
    const waits = new Map<string, OverlapWait>([
      [
        "promoted",
        { sinceMs: t0 - 200_000, tier3SinceMs: t0 - 150_000, promotedMs: null },
      ],
    ]);
    const placed = walkOverlap(candidates, busy, waits, tightModel, t0);
    expect(placed.map((p) => p.candidate.workId)).toEqual([
      "urgent",
      "promoted",
      "clean",
      "over-bound",
    ]);
    expect(placed[0]?.expedited).toBe(true);
    expect(placed[1]?.promoted).toBe(true);
    expect(placed[1]?.tier).toBe(1);
    expect(placed[3]?.tier).toBe(3);
    expect(placed[3]?.promotesAtMs).toBe(t0 + 100_000 + 1);
  });

  test("overlapTurns dynamically reweighs remaining candidates when an earlier candidate starts", () => {
    const fileModel = createOverlapModel({
      settings: { maxPerFile: 1, fileRate: 0.5 },
    });
    const turns = overlapTurns(
      [
        { workId: "first", priority: "high", footprint: fp(["x.ts"]) },
        { workId: "second", priority: "high", footprint: fp(["x.ts"]) },
        { workId: "independent", priority: "low", footprint: fp(["y.ts"]) },
      ],
      [],
      new Map(),
      fileModel,
      5_000,
    );
    const first = turns.next();
    expect(first.done).toBe(false);
    expect(first.value?.candidate.workId).toBe("first");
    expect(first.value?.tier).toBe(1);

    // Admitting `first` pushes `second` to tier 3, so `independent` (tier 1) overtakes `second`.
    const next = turns.next(true);
    expect(next.done).toBe(false);
    expect(next.value?.candidate.workId).toBe("independent");
    expect(next.value?.tier).toBe(1);

    const last = turns.next(true);
    expect(last.done).toBe(false);
    expect(last.value?.candidate.workId).toBe("second");
    expect(last.value?.tier).toBe(3);
  });

  test("combines footprints and waits accurately for batches", () => {
    const merged = combinedFootprint([fp(["a.ts"]), UNKNOWN_FOOTPRINT]);
    expect(merged.known).toBe(true);
    expect(merged.incomplete).toBe(true);
    expect(merged.files).toEqual(["a.ts"]);

    const wait = combinedWait(
      [
        undefined,
        { sinceMs: 200, tier3SinceMs: 300, promotedMs: null },
        { sinceMs: 100, tier3SinceMs: null, promotedMs: 500 },
      ],
      1_000,
    );
    expect(wait).toEqual({
      sinceMs: 1_000,
      tier3SinceMs: null,
      promotedMs: null,
    });
    const all = combinedWait(
      [
        { sinceMs: 200, tier3SinceMs: 300, promotedMs: 500 },
        { sinceMs: 100, tier3SinceMs: 250, promotedMs: 700 },
      ],
      1_000,
    );
    expect(all).toEqual({ sinceMs: 200, tier3SinceMs: 300, promotedMs: 700 });
    expect(DEFAULT_OVERLAP.maxPerFile).toBe(4);
  });
});

describe("serialized area holds", () => {
  const globs = (area: string) =>
    area === "schema" ? ["packages/hub/src/storage/**"] : [];

  test("holds pickups reaching an occupied serialized area and holds unknown footprints conservatively", () => {
    expect(
      reachesArea(fp(["packages/hub/src/storage/work.ts"]), "schema", {
        areaGlobs: globs,
      }),
    ).toBe(true);

    const held = serialPickupHolds({
      areas: ["schema"],
      areaGlobs: globs,
      candidates: [
        {
          workId: "known-conflict",
          itemIds: ["1"],
          footprint: fp(["packages/hub/src/storage/work.ts"]),
          expedited: false,
        },
        {
          workId: "unknown-candidate",
          itemIds: ["2"],
          footprint: UNKNOWN_FOOTPRINT,
          expedited: false,
        },
        {
          workId: "expedited-fix",
          itemIds: ["3"],
          footprint: fp(["packages/hub/src/storage/work.ts"]),
          expedited: true,
        },
        {
          workId: "expedited-second",
          itemIds: ["4"],
          footprint: fp(["packages/hub/src/storage/work.ts"]),
          expedited: true,
        },
      ],
      inFlight: [inFlight("#42", fp(["packages/hub/src/storage/schema.ts"]))],
    });

    // Expedited bypasses open pull request #42, then occupies the area for later pickups.
    expect(held.has("expedited-fix")).toBe(false);
    expect(held.get("expedited-second")?.behind).toBe("expedited-fix");
    expect(held.get("known-conflict")?.behind).toBe("#42");
    expect(held.get("unknown-candidate")?.unknown).toBe("candidate");
  });

  test("expedited pickup is still held behind an active pickup in flight", () => {
    const held = serialPickupHolds({
      areas: ["schema"],
      areaGlobs: globs,
      candidates: [
        {
          workId: "urgent-2",
          itemIds: ["2"],
          footprint: fp(["packages/hub/src/storage/work.ts"]),
          expedited: true,
        },
      ],
      inFlight: [
        inFlight("pickup-1", fp(["packages/hub/src/storage/schema.ts"]), {
          kind: "pickup",
        }),
      ],
    });
    expect(held.get("urgent-2")?.behind).toBe("pickup-1");
  });

  test("handles mid-segment **, brace alternations with slashes, trailing-slash dir normalization, and per-member waits", () => {
    expect(globProblem("packages/hub/**")).toBeNull();
    expect(globProblem("")).not.toBeNull();
    expect(globProblem("packages/{a,b")).not.toBeNull();
    expect(globProblem("src/[z-a].ts")).not.toBeNull();

    // Mid-segment `**/` must not erase the preceding literal prefix `foo`.
    expect(matchesGlob("src/foobar/bar.ts", "src/foo**/bar.ts")).toBe(true);
    expect(matchesGlob("src/foo/sub/bar.ts", "src/foo**/bar.ts")).toBe(true);
    expect(matchesGlob("src/bar.ts", "src/foo**/bar.ts")).toBe(false);

    // Brace alternations containing `/` work in dir reachability and glob intersection.
    expect(
      globReachesDir("{packages/hub,packages/cli}/index.ts", "packages/cli"),
    ).toBe(true);
    expect(
      globReachesDir("{packages/hub,packages/cli}/index.ts", "packages/web"),
    ).toBe(false);
    expect(
      globsMeet("{packages/hub,packages/cli}/index.ts", "packages/cli/**/*.ts"),
    ).toBe(true);

    // `dirs` entries without a trailing slash normalize to `dir/` and never prefix-match sibling dirs.
    const model = createOverlapModel({ settings: { boundPatienceMs: 10_000 } });
    expect(canonicalFootprint(fp([], ["packages/hub"]), model).dirs).toEqual([
      "packages/hub/",
    ]);
    expect(
      reachesArea(fp([], ["packages/hub"]), "hub-extra", {
        areaGlobs: (area) =>
          area === "hub-extra" ? ["packages/hub-extra/**"] : [],
      }),
    ).toBe(false);

    // Per-member wait updates do not copy another member's prior promotion onto a fresh member.
    const freshWait = advanceMemberWait(
      undefined,
      3,
      false,
      1_000,
      model.settings,
    );
    expect(freshWait).toEqual({
      sinceMs: 1_000,
      tier3SinceMs: 1_000,
      promotedMs: null,
    });
    const promotedWait = advanceMemberWait(
      { sinceMs: 0, tier3SinceMs: 0, promotedMs: null },
      3,
      false,
      20_000,
      model.settings,
    );
    expect(promotedWait?.promotedMs).toBe(20_000);

    // Malformed globs fail closed consistently in globReachesDir and globsMeet.
    expect(globReachesDir("packages/hub/{a,b", "packages/hub")).toBe(false);
    expect(globsMeet("packages/hub/{a,b", "packages/hub/**")).toBe(false);

    // Serialized-area behind ref is deterministic regardless of inFlight array ordering.
    const inFlightA = inFlight("#10", fp(["packages/hub/src/storage/a.ts"]));
    const inFlightB = inFlight("#20", fp(["packages/hub/src/storage/b.ts"]));
    const cand = {
      workId: "c1",
      itemIds: ["1"],
      footprint: fp(["packages/hub/src/storage/c.ts"]),
      expedited: false,
    };
    const holdAB = serialPickupHolds({
      areas: ["schema"],
      areaGlobs: globs,
      candidates: [cand],
      inFlight: [inFlightA, inFlightB],
    });
    const holdBA = serialPickupHolds({
      areas: ["schema"],
      areaGlobs: globs,
      candidates: [cand],
      inFlight: [inFlightB, inFlightA],
    });
    expect(holdAB.get("c1")?.behind).toBe("#10");
    expect(holdBA.get("c1")?.behind).toBe("#10");
  });
});
