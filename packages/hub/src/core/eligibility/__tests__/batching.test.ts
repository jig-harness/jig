import { describe, expect, test } from "bun:test";
import {
  type BatchCandidate,
  batchPickups,
  inFlightBucketOf,
  siblingAffinity,
} from "../batching.ts";
import { createOverlapModel } from "../overlap.ts";
import {
  type BatchPolicy,
  type Footprint,
  type InFlightWork,
  UNKNOWN_FOOTPRINT,
} from "../types.ts";

const POLICY: BatchPolicy = {
  enabled: true,
  maxItems: 3,
  pointBudget: 4,
  sizePoints: { xs: 1, small: 2, medium: 3 },
  ownPickupSizes: ["medium"],
  soloFlags: ["manual-ops"],
};

function fp(files: readonly string[], dirs: readonly string[] = []): Footprint {
  return { known: true, files, dirs, areas: [] };
}

function item(
  id: string,
  overrides: Partial<BatchCandidate> = {},
): BatchCandidate {
  return {
    workId: `acme/app#${id}`,
    itemId: id,
    lane: "core",
    priority: 3,
    size: "xs",
    areas: ["hub"],
    footprint: fp([`packages/hub/src/${id}.ts`]),
    ...overrides,
  };
}

describe("work-batch grouping", () => {
  test("groups same-area small items within priority lane and excludes urgent, solo-flagged and verdict sizes", () => {
    const groups = batchPickups(
      [
        item("1", { size: "small" }), // 2 pts
        item("2", { size: "xs", labels: ["security"] }), // solo flag
        item("3", { size: "xs", priority: 1 }), // urgent
        item("4", { size: "medium" }), // verdict size -> own pickup
        item("5", { size: "xs", lane: "tactical" }), // different lane
        item("6", { size: "small" }), // 2 pts -> fits with #1 (total 4 pts)
        item("7", { size: "xs" }), // overflows 4-pt budget -> independent
      ],
      { policy: POLICY },
    );

    const lead = groups.find((g) => g.leadWorkId === "acme/app#1");
    expect(lead?.memberItemIds).toEqual(["1", "6"]);
    expect(groups.map((g) => g.leadWorkId)).toEqual([
      "acme/app#1",
      "acme/app#2",
      "acme/app#3",
      "acme/app#4",
      "acme/app#5",
      "acme/app#7",
    ]);
  });

  test("isolates in-flight compatibility buckets so overlapping or unknown siblings never drag clean items down", () => {
    const model = createOverlapModel({ settings: { maxPerFile: 1 } });
    const inFlight: InFlightWork[] = [
      {
        kind: "pull-request",
        ref: "#99",
        footprint: fp(["packages/hub/src/shared.ts"]),
        quiet: false,
      },
    ];
    expect(
      inFlightBucketOf(fp(["packages/hub/src/clean.ts"]), inFlight, model),
    ).toBe("clean");
    expect(
      inFlightBucketOf(fp(["packages/hub/src/shared.ts"]), inFlight, model),
    ).toBe("bound");
    expect(inFlightBucketOf(UNKNOWN_FOOTPRINT, inFlight, model)).toBe(
      "unknown",
    );

    const groups = batchPickups(
      [
        item("clean-1", { footprint: fp(["packages/hub/src/a.ts"]) }),
        item("unknown-1", { footprint: UNKNOWN_FOOTPRINT }),
        item("bound-1", { footprint: fp(["packages/hub/src/shared.ts"]) }),
        item("clean-2", { footprint: fp(["packages/hub/src/b.ts"]) }),
      ],
      { policy: POLICY, inFlight, overlapModel: model },
    );
    const cleanBatch = groups.find((g) => g.leadWorkId === "acme/app#clean-1");
    expect(cleanBatch?.memberItemIds).toEqual(["clean-1", "clean-2"]);
    expect(
      groups.find((g) => g.leadWorkId === "acme/app#unknown-1")?.memberItemIds,
    ).toEqual(["unknown-1"]);
    expect(
      groups.find((g) => g.leadWorkId === "acme/app#bound-1")?.memberItemIds,
    ).toEqual(["bound-1"]);
  });

  test("prefers siblings by shared file > shared directory > same epic > rank", () => {
    const model = createOverlapModel({});
    expect(
      siblingAffinity(
        fp(["a/x.ts"]),
        "epic-1",
        fp(["a/x.ts"]),
        "epic-1",
        model,
      ),
    ).toBe(7);
    expect(
      siblingAffinity(
        fp(["a/x.ts"]),
        "epic-1",
        fp(["a/y.ts"]),
        undefined,
        model,
      ),
    ).toBe(4);
    expect(
      siblingAffinity(
        fp(["a/x.ts"]),
        "epic-1",
        fp(["b/z.ts"]),
        "epic-1",
        model,
      ),
    ).toBe(2);

    const groups = batchPickups(
      [
        item("lead", {
          size: "small", // 2 pts
          epicId: "epic-1",
          footprint: fp(["packages/hub/src/core/a.ts"]),
        }),
        item("other-dir", {
          size: "small",
          footprint: fp(["packages/hub/src/other/z.ts"]),
        }),
        item("same-epic", {
          size: "small",
          epicId: "epic-1",
          footprint: fp(["packages/hub/src/other/y.ts"]),
        }),
        item("same-file", {
          size: "small",
          footprint: fp(["packages/hub/src/core/a.ts"]),
        }),
      ],
      {
        policy: { ...POLICY, maxItems: 2, pointBudget: 4 },
        inFlight: [],
        overlapModel: model,
      },
    );
    // Budget fits lead + 1 sibling -> `same-file` beats `same-epic` and `other-dir`.
    expect(groups[0]?.memberItemIds).toEqual(["lead", "same-file"]);
  });

  test("splits non-contiguous batches when enforceOrderContiguity is enabled", () => {
    const model = createOverlapModel({});
    const ordered = [
      item("1", { size: "small", areas: ["core"], lane: "core" }),
      item("2", { size: "small", areas: ["docs"], lane: "tactical" }),
      item("3", { size: "small", areas: ["core"], lane: "core" }),
    ];
    const nonContiguous = batchPickups(ordered, {
      policy: POLICY,
      inFlight: [],
      overlapModel: model,
      enforceOrderContiguity: false,
    });
    expect(nonContiguous.map((g) => g.memberItemIds)).toEqual([
      ["1", "3"],
      ["2"],
    ]);

    const contiguous = batchPickups(ordered, {
      policy: POLICY,
      inFlight: [],
      overlapModel: model,
      enforceOrderContiguity: true,
    });
    // Item `2` sits between `1` and `3`, so `3` cannot leapfrog `2` into `1`'s batch.
    expect(contiguous.map((g) => g.memberItemIds)).toEqual([
      ["1"],
      ["2"],
      ["3"],
    ]);
  });

  test("excludes unprioritized, priority 0, and custom expedited priorities from batching", () => {
    const highExpedited = createOverlapModel({
      settings: { expedite: ["urgent", "high"] },
    });
    const groups = batchPickups(
      [
        item("high-1", { priority: 2, size: "small", areas: ["core"] }),
        item("high-2", { priority: 2, size: "small", areas: ["core"] }),
        item("unpri-1", {
          priority: undefined,
          size: "small",
          areas: ["core"],
        }),
        item("zero-1", { priority: 0, size: "small", areas: ["core"] }),
        item("med-1", { priority: 3, size: "small", areas: ["core"] }),
        item("med-2", { priority: 3, size: "small", areas: ["core"] }),
      ],
      {
        policy: POLICY,
        inFlight: [],
        overlapModel: highExpedited,
      },
    );
    expect(groups.map((g) => g.memberItemIds)).toEqual([
      ["high-1"],
      ["high-2"],
      ["unpri-1"],
      ["zero-1"],
      ["med-1", "med-2"],
    ]);
  });
});
