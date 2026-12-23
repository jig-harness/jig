/**
 * The authored size budget: closed oversize reason classes, expected size
 * ranges, and the merged-size distribution command's aggregation.
 */
import { describe, expect, it } from "bun:test";
import {
  OVERSIZE_REASON_CLASSES,
  parseOversizeAcceptance,
  parseSizeRanges,
  sizeBudgetFit,
  sizeBudgetWarning,
} from "../../../../plugin/shared/drive/size-budget.ts";
import { parsePrPolicy } from "../../../../plugin/shared/drive/pr-policy.ts";
import {
  formatRangesYaml,
  issueNumbersIn,
  rangesFrom,
  sizeFromLabels,
  summarize,
  workTypeFrom,
} from "../../../../packages/harness/src/skills/do-item/lib/size-distribution.ts";
import { measureChange } from "../../../../packages/harness/src/skills/do-item/lib/change-size.ts";

describe("oversize reason classes", () => {
  it("parses a class prefix and normalizes spelling", () => {
    expect(
      parseOversizeAcceptance(
        "Mechanical rewrite: moved the module files",
        null,
      ),
    ).toEqual({
      ok: true,
      reasonClass: "mechanical-rewrite",
      reason: "moved the module files",
    });
    expect(
      parseOversizeAcceptance(
        "the lockfile moved",
        "generated-output-outside-declared-paths",
      ),
    ).toEqual({
      ok: true,
      reasonClass: "generated-output-outside-declared-paths",
      reason: "the lockfile moved",
    });
  });

  it("refuses an acceptance without a class and names the closed list", () => {
    const missing = parseOversizeAcceptance("one generated migration", null);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toContain("needs a reason class");
      for (const c of OVERSIZE_REASON_CLASSES)
        expect(missing.reason).toContain(c);
    }
    const bad = parseOversizeAcceptance("because: I said so", null);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toContain("not one of");
    const noReason = parseOversizeAcceptance("indivisible-change:", null);
    expect(noReason.ok).toBe(false);
  });
});

describe("size ranges", () => {
  const ranges = parseSizeRanges([
    { size: "xs", min: 1, max: 10 },
    { size: "large", min: 11, max: 100 },
  ]);

  it("parses ranges and checks them in the policy", () => {
    expect(ranges).toEqual([
      { size: "xs", min: 1, max: 10 },
      { size: "large", min: 11, max: 100 },
    ]);
    expect(
      parsePrPolicy({ pull_requests: { size_ranges: ranges } }).sizeRanges,
    ).toEqual(ranges);
    expect(() => parseSizeRanges([{ size: "xs", min: 10, max: 1 }])).toThrow(
      "min must not be larger",
    );
    expect(() =>
      parseSizeRanges([
        { size: "xs", min: 1, max: 2 },
        { size: "XS", min: 1, max: 2 },
      ]),
    ).toThrow("appears twice");
  });

  it("warns when a size implies or may exceed the budget", () => {
    expect(sizeBudgetFit(ranges, "xs", 50)).toEqual({
      range: { size: "xs", min: 1, max: 10 },
      fit: "fits",
    });
    expect(sizeBudgetFit(ranges, "large", 50)).toEqual({
      range: { size: "large", min: 11, max: 100 },
      fit: "may-exceed",
    });
    expect(
      sizeBudgetWarning([{ size: "xl", min: 101, max: 500 }], "xl", 50),
    ).toContain("implies a pull request over");
    expect(
      sizeBudgetWarning([{ size: "large", min: 11, max: 100 }], "large", 50),
    ).toContain("upper end is over");
    expect(sizeBudgetWarning(ranges, "large", null)).toBeNull();
    expect(sizeBudgetWarning(ranges, "none", 50)).toBeNull();
  });
});

describe("merged size distribution", () => {
  const samples = [
    { pr: 1, lines: 10, issueSize: "xs", workType: "bug" },
    { pr: 2, lines: 40, issueSize: "xs", workType: "bug" },
    { pr: 3, lines: 50, issueSize: "small", workType: "feature" },
    { pr: 4, lines: 500, issueSize: "medium", workType: "feature" },
    { pr: 5, lines: 300, issueSize: null, workType: null },
  ];

  it("groups by issue size and kind of work with the share over the budget", () => {
    const report = summarize(samples, 100);
    expect(report.total).toBe(5);
    expect(report.groups.map((g) => [g.size, g.workType, g.count])).toEqual([
      ["xs", "bug", 2],
      ["small", "feature", 1],
      ["medium", "feature", 1],
      ["unsized", "unknown", 1],
    ]);
    expect(report.groups[0]?.median).toBe(25);
    expect(report.groups[0]?.over).toBe(0);
    expect(report.groups[2]?.shareOver).toBe(1);
    expect(report.overall.count).toBe(5);
    expect(report.overall.over).toBe(2);
    expect(report.overall.shareOver).toBe(0.4);
  });

  it("draws expected ranges from merged sizes and omits unsized samples", () => {
    expect(rangesFrom(samples)).toEqual([
      { size: "xs", min: 10, max: 40 },
      { size: "small", min: 50, max: 50 },
      { size: "medium", min: 500, max: 500 },
    ]);
    expect(formatRangesYaml([{ size: "xs", min: 1, max: 2 }])).toContain(
      "size: xs, min: 1, max: 2",
    );
  });

  it("reads the issue size, work type and closing issue numbers", () => {
    expect(sizeFromLabels(["area:api", "small"])).toBe("small");
    expect(sizeFromLabels(["size:xs"])).toBe("xs");
    expect(sizeFromLabels(["area:api"])).toBeNull();
    expect(
      workTypeFrom(["bug"], null, { bug: ["bug"], feature: ["feature"] }),
    ).toBe("bug");
    expect(
      workTypeFrom(["type:feature"], null, { feature: ["type:feature"] }),
    ).toBe("feature");
    expect(issueNumbersIn("Fixes #12, closes #13")).toEqual([12, 13]);
    expect(issueNumbersIn("Related to #9")).toEqual([9]);
  });
});

describe("measureChange authored rules", () => {
  it("counts a rename's own changed lines only and leaves declared paths out", () => {
    const rules = [
      { pattern: "gen/**", kind: "glob" as const, why: "declared generated" },
      { pattern: "bun.lock", kind: "basename" as const, why: "a lockfile" },
      { pattern: "vendor", kind: "vendor" as const, why: "a vendored path" },
    ];
    const measured = measureChange(
      [
        "5\t0\tsrc/a.ts",
        "0\t0\told.ts => src/a.ts",
        "200\t0\tgen/output.ts",
        "100\t0\tsub/bun.lock",
        "100\t0\tthird/vendor/lib.js",
      ].join("\n"),
      rules,
    );
    expect(measured.changedLines).toBe(5);
    expect(measured.uncounted.map((u) => [u.path, u.lines, u.why])).toEqual([
      ["gen/output.ts", 200, "declared generated"],
      ["sub/bun.lock", 100, "a lockfile"],
      ["third/vendor/lib.js", 100, "a vendored path"],
    ]);
  });
});

describe("measureChange across a counted and an uncounted path", () => {
  const rules = [
    { pattern: "vendor", kind: "vendor" as const, why: "a vendored path" },
  ];
  it("counts the authored side of a move into or out of a vendored path", () => {
    const into = measureChange("4\t1\t{vendor => src}/lib.ts", rules);
    expect(into.changedLines).toBe(4);
    expect(into.uncounted).toEqual([
      { path: "{vendor => src}/lib.ts", lines: 1, why: "a vendored path" },
    ]);
    const out = measureChange("2\t3\tsrc/lib.ts => vendor/lib.ts", rules);
    expect(out.changedLines).toBe(3);
    expect(out.uncounted).toEqual([
      { path: "src/lib.ts => vendor/lib.ts", lines: 2, why: "a vendored path" },
    ]);
  });
});

describe("oversize reason class lookup", () => {
  it("refuses names inherited from Object.prototype", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      const r = parseOversizeAcceptance(`${name}: one big change`, null);
      expect(r.ok).toBe(false);
      expect(parseOversizeAcceptance("one big change", name).ok).toBe(false);
    }
  });
});
