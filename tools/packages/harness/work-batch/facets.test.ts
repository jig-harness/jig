/**
 * work-batch where the repository keeps size and type as issue facets: the
 * pool read by the size facet, the gaps by the facets an issue lacks, the
 * batch sizes read whatever store size is in, and today's label reading
 * where the taxonomy has no size group.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Defect } from "../../../../plugin/shared/errors.ts";
import {
  renderTable,
  run,
} from "../../../../packages/harness/src/skills/work-batch/candidates.ts";
import {
  batchScreenAllowance,
  batchScreens,
} from "../../../../packages/harness/src/skills/work-batch/lib/gaps.ts";
import {
  describeReason,
  excludeReason,
} from "../../../../packages/harness/src/skills/work-batch/lib/eligibility.ts";
import { batchPolicy } from "../../../../packages/harness/src/skills/work-batch/lib/policy.ts";
import {
  catalog,
  facetPolicy,
  fakeTracker,
  issue,
  OVERLAY,
  policy,
  relabel,
  taxonomyFacets,
} from "./helpers.ts";

const F = facetPolicy();
/** The pool labels an issue carries, with no size label: the size is the facet's. */
const base = relabel(issue("ENG-0").labels, ["small"]);
/** An eligible small bug, its type and size in their facets. */
const faceted = (key: string, over: Parameters<typeof issue>[1] = {}) =>
  issue(key, { labels: base, type: "bug", size: "small", ...over });
const opts = () => ({
  limit: F.maxItems,
  budget: F.pointBudget,
  claimed: new Set<string>(),
});
const ids = (list: ReadonlyArray<{ identifier: string }>) =>
  list.map((i) => i.identifier);

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "work-batch-facets-"));
  scratch.push(dir);
  return dir;
}

describe("the pool, by the size facet", () => {
  it("reads the batchable sizes from the size facet, never from size labels", async () => {
    const tracker = fakeTracker([
      faceted("ENG-1"),
      faceted("ENG-2", { size: "large" }),
      faceted("ENG-3", { size: null, labels: [...base, "small"] }),
    ]);
    const p = await run(tracker, catalog(), F, "billing", opts(), root());
    expect(tracker.queries[0]).toEqual({
      withSomeOf: [["area:billing"]],
      facets: { oneOf: { size: ["xs", "small", "medium"] } },
    });
    expect(ids(p.candidates)).toEqual(["ENG-1"]);
    expect(p.candidates[0]).toMatchObject({ size: "small", points: 2 });
  });

  it("lists an issue that lacks a priority or a size as a gap, and nothing else", async () => {
    const tracker = fakeTracker([
      faceted("ENG-1"),
      faceted("ENG-2", { priority: 0 }),
      faceted("ENG-3", { size: null }),
      faceted("ENG-4", { priority: 0, size: null }),
      faceted("ENG-5", { size: null, labels: [...base, "epic"] }),
      faceted("ENG-6", { priority: 0, size: "xl" }),
    ]);
    const p = await run(tracker, catalog(), F, "billing", opts(), root());
    expect(tracker.queries[1]).toEqual({
      withSomeOf: [["area:billing"]],
      facets: { missing: ["priority", "size"] },
    });
    expect(ids(p.candidates)).toEqual(["ENG-1"]);
    expect(p.labellingGaps.map((g) => [g.identifier, g.missing])).toEqual([
      ["ENG-2", ["priority"]],
      ["ENG-3", ["size"]],
      ["ENG-4", ["priority", "size"]],
    ]);
    expect(ids(p.excluded)).toEqual([]);
    expect(p.warnings).toEqual([]);
  });

  it("holds back an epic's child with no priority as a gap", async () => {
    const epic = faceted("ENG-9", { labels: [...base, "epic"] });
    const tracker = fakeTracker([epic], {
      children: {
        "ENG-9": [faceted("ENG-10"), faceted("ENG-11", { priority: 0 })],
      },
    });
    const p = await run(tracker, catalog(), F, "ENG-9", opts(), root());
    expect(ids(p.candidates)).toEqual(["ENG-10"]);
    expect(p.labellingGaps.map((g) => [g.identifier, g.missing])).toEqual([
      ["ENG-11", ["priority"]],
    ]);
  });

  it("keeps batchable epic children and checks later unsized children when one child screen lookup fails", async () => {
    const epic = faceted("ENG-9", { labels: [...base, "epic"], isEpic: true });
    const tracker = fakeTracker([epic], {
      children: {
        "ENG-9": [
          faceted("ENG-10"),
          faceted("ENG-11", { size: null, nativeType: "Bug" }),
          faceted("ENG-12", { size: null, nativeType: "Sub-task" }),
          faceted("ENG-13"),
        ],
      },
    });
    const lookedUp: string[] = [];
    tracker.unavailableFacets = async (_type, _facets, key) => {
      lookedUp.push(key ?? "");
      if (key === "ENG-11") throw new Error("500 Internal Server Error");
      if (key === "ENG-12") return ["size"];
      return [];
    };
    const p = await run(tracker, catalog(), F, "ENG-9", opts(), root());
    expect(ids(p.candidates)).toEqual(["ENG-10", "ENG-13"]);
    expect(lookedUp).toEqual(["ENG-11", "ENG-12"]);
    expect(p.excluded).toEqual([
      expect.objectContaining({
        identifier: "ENG-11",
        reason: {
          kind: "not-batchable-size",
          size: null,
          screenUnchecked: true,
        },
      }),
      expect.objectContaining({
        identifier: "ENG-12",
        reason: { kind: "not-batchable-size", size: null, unavailable: true },
      }),
    ]);
    const firstExcluded = p.excluded[0];
    expect(firstExcluded).toBeDefined();
    if (firstExcluded !== undefined) {
      expect(describeReason(firstExcluded.reason, F)).toContain(
        "edit screen could not be checked",
      );
      expect(describeReason(firstExcluded.reason, F)).not.toContain(
        "set one of",
      );
    }
    expect(p.warnings).toEqual([expect.stringContaining("ENG-11")]);
    expect(p.warnings[0]).toContain("500 Internal Server Error");
  });

  it("keeps batchable children and warns without calling later screens when one child screen lookup times out", async () => {
    const tracker = fakeTracker([]);
    const lookedUp: string[] = [];
    tracker.unavailableFacets = async (_type, _facets, key, signal) => {
      lookedUp.push(key ?? "");
      return await new Promise<Array<"priority" | "type" | "size">>(
        (_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason ?? new Error("aborted")),
            { once: true },
          );
        },
      );
    };
    const warnings: string[] = [];
    const checked = await batchScreens(
      tracker,
      F,
      [
        faceted("ENG-10"),
        faceted("ENG-11", { size: null, nativeType: "Bug" }),
        faceted("ENG-12", { size: null, nativeType: "Bug" }),
        faceted("ENG-13"),
      ],
      batchScreenAllowance(25),
      warnings,
    );
    expect(checked.map((i) => i.identifier)).toEqual([
      "ENG-10",
      "ENG-11",
      "ENG-12",
      "ENG-13",
    ]);
    expect(lookedUp).toEqual(["ENG-11"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ENG-11");
    expect(warnings[0]).toContain("ENG-12");
  });

  it("keeps remaining labelling gaps when one gap screen lookup fails during readPool", async () => {
    const tracker = fakeTracker([
      faceted("ENG-1"),
      faceted("ENG-2", { size: null, nativeType: "Bug" }),
      faceted("ENG-3", { size: null, nativeType: "Sub-task" }),
      faceted("ENG-4", { size: null, nativeType: "Task" }),
    ]);
    tracker.unavailableFacets = async (_type, _facets, key) => {
      if (key === "ENG-2") throw new Error("403 Forbidden");
      if (key === "ENG-3") return ["size"];
      return [];
    };
    const p = await run(tracker, catalog(), F, "billing", opts(), root());
    expect(ids(p.candidates)).toEqual(["ENG-1"]);
    expect(p.labellingGaps.map((g) => [g.identifier, g.missing])).toEqual([
      ["ENG-4", ["size"]],
    ]);
    expect(p.warnings).toEqual([expect.stringContaining("ENG-2")]);
    expect(p.warnings[0]).toContain("403 Forbidden");
  });

  for (const count of [6, 12]) {
    it(`names all ${count} unreadable-screen issues in the warning, sanitizes errors, and gives none ordinary gap advice`, async () => {
      const unreadable = Array.from({ length: count }, (_, i) =>
        faceted(`ENG-${i + 11}`, {
          size: null,
          priority: i === count - 1 ? 0 : 2,
          nativeType: "Bug",
        }),
      );
      const tracker = fakeTracker([
        faceted("ENG-1"),
        faceted("ENG-4", { size: null, nativeType: "Task" }),
        ...unreadable,
      ]);
      tracker.unavailableFacets = async (_type, _facets, key) => {
        if (key === "ENG-4") return [];
        if (key === "ENG-12") throw new Error("502\nBad\u001b[31m Gateway");
        throw new Error("500 Internal Server Error");
      };
      const p = await run(tracker, catalog(), F, "billing", opts(), root());
      expect(ids(p.candidates)).toEqual(["ENG-1"]);
      expect(p.labellingGaps.map((g) => [g.identifier, g.missing])).toEqual([
        ["ENG-4", ["size"]],
      ]);
      const expectedKeys = unreadable.map((i) => i.identifier).join(", ");
      expect(p.warnings).toEqual([
        `screen check failed for ${expectedKeys} (500 Internal Server Error; 502Bad[31m Gateway); whether their edit screens offer size is unknown`,
      ]);
      const table = renderTable(p, F);
      const gapsSection = table.slice(
        table.indexOf("Labelling gaps"),
        table.indexOf("WARNING:"),
      );
      expect(gapsSection).toContain("ENG-4");
      for (const issue of unreadable) {
        expect(gapsSection).not.toContain(issue.identifier);
        expect(p.warnings[0]).toContain(issue.identifier);
      }
    });

    it(`names all ${count} unreadable-screen epic children and holds each back without ordinary size-setting advice`, async () => {
      const epic = faceted("ENG-9", {
        labels: [...base, "epic"],
        isEpic: true,
      });
      const unreadable = Array.from({ length: count }, (_, i) =>
        faceted(`ENG-${i + 11}`, { size: null, nativeType: "Bug" }),
      );
      const tracker = fakeTracker([epic], {
        children: {
          "ENG-9": [faceted("ENG-10"), ...unreadable],
        },
      });
      tracker.unavailableFacets = async () => {
        throw new Error("500 Internal Server Error");
      };
      const p = await run(tracker, catalog(), F, "ENG-9", opts(), root());
      expect(ids(p.candidates)).toEqual(["ENG-10"]);
      expect(p.excluded).toHaveLength(count);
      const table = renderTable(p, F);
      for (const issue of unreadable) {
        expect(p.warnings[0]).toContain(issue.identifier);
        const held = p.excluded.find((e) => e.identifier === issue.identifier);
        expect(held?.reason).toEqual({
          kind: "not-batchable-size",
          size: null,
          screenUnchecked: true,
        });
      }
      expect(table).not.toContain("set one of");
      expect(table).not.toContain("and 1 more");
    });
  }

  it("rethrows Defect from screen lookups on both epic and area proposals instead of turning a bug into a warning", async () => {
    const epic = faceted("ENG-9", { labels: [...base, "epic"], isEpic: true });
    const epicTracker = fakeTracker([epic], {
      children: {
        "ENG-9": [
          faceted("ENG-10"),
          faceted("ENG-11", { size: null, nativeType: "Bug" }),
        ],
      },
    });
    epicTracker.unavailableFacets = async () => {
      throw new Defect("broken screen reader invariant");
    };
    await expect(
      run(epicTracker, catalog(), F, "ENG-9", opts(), root()),
    ).rejects.toThrow(Defect);

    const areaTracker = fakeTracker([
      faceted("ENG-1"),
      faceted("ENG-2", { size: null, nativeType: "Bug" }),
    ]);
    areaTracker.unavailableFacets = async () => {
      throw new Defect("broken screen reader invariant");
    };
    await expect(
      run(areaTracker, catalog(), F, "billing", opts(), root()),
    ).rejects.toThrow(Defect);
  });
});

describe("eligibility, by the facets", () => {
  const none = { claimed: new Set<string>() };

  it("holds back an issue with no size, naming the sizes to set", () => {
    const reason = excludeReason(faceted("ENG-1", { size: null }), F, none);
    expect(reason).toEqual({ kind: "not-batchable-size", size: null });
    expect(describeReason(reason as NonNullable<typeof reason>, F)).toBe(
      "no size; set one of `xs`, `small`, `medium` if it fits, and re-run",
    );
  });

  it("reads the type from the type facet, never from type labels", () => {
    expect(excludeReason(faceted("ENG-1"), F, none)).toBeNull();
    expect(
      excludeReason(
        faceted("ENG-1", { type: null, labels: [...base, "feature"] }),
        F,
        none,
      ),
    ).toEqual({ kind: "no-type-label" });
  });
});

describe("the batch sizes, whatever store size is in", () => {
  it("reads each size setting as a size value or as the label of one", () => {
    const overlay = {
      ...OVERLAY,
      issue_tracker: {
        adapter: "linear",
        team: "ENG",
        facets: { size: { store: "label", prefix: "size:" } },
        labels: { batch_sizes: ["size:xs", "size:small"] },
      },
      work_batch: {
        sizes: ["size:xs", "size:small", "large"],
        size_points: { "size:xs": 1, small: 3 },
        ranking: { sizes: { "size:small": 4 } },
      },
    };
    const p = batchPolicy(overlay, catalog(), taxonomyFacets(overlay));
    expect(p.facets).toBe(true);
    expect(p.batchSizes).toEqual(["xs", "small"]);
    expect(p.sizes).toEqual(["xs", "small", "large"]);
    expect({ ...p.sizePoints }).toEqual({ xs: 1, small: 3 });
    expect({ ...p.ranking.sizes }).toEqual({ small: 4 });
  });

  it("keeps reading sizes from labels where the taxonomy has no size group, and types from their facet", async () => {
    const p = batchPolicy(OVERLAY, catalog(), taxonomyFacets(OVERLAY, null));
    expect(p.facets).toBe(false);
    expect(p).toEqual({ ...policy(), typeFacet: true });
    const tracker = fakeTracker([issue("ENG-1", { type: "bug" })]);
    const proposal = await run(
      tracker,
      catalog(),
      p,
      "billing",
      opts(),
      root(),
    );
    expect(tracker.queries[0]).toEqual({
      withSomeOf: [["area:billing"], ["xs", "small", "medium"]],
    });
    expect(ids(proposal.candidates)).toEqual(["ENG-1"]);
  });

  it("lists an issue in the pool with no priority as a gap where sizes are labels", async () => {
    const tracker = fakeTracker([
      issue("ENG-1"),
      issue("ENG-2", { priority: 0 }),
    ]);
    const p = await run(
      tracker,
      catalog(),
      policy(),
      "billing",
      opts(),
      root(),
    );
    expect(ids(p.candidates)).toEqual(["ENG-1"]);
    expect(p.labellingGaps.map((g) => [g.identifier, g.missing])).toEqual([
      ["ENG-2", ["priority"]],
    ]);
  });
});
