/**
 * Tests for frozen case selection, missing-evidence reporting, control
 * classification, timestamp validation, simplified artifacts, and
 * unified-diff line extraction for lens triggers.
 */
import { describe, expect, it } from "bun:test";
import { extractFileLines, selectSample } from "./cases.ts";
import { rawControlCases } from "./synthetic.ts";

describe("selectSample", () => {
  it("keeps all four control kinds separate from ordinary cases and parses simplified snapshots", () => {
    const sample = selectSample(rawControlCases());
    expect(sample.missing).toEqual([]);
    expect(sample.counts.candidates).toBe(7);
    expect(sample.counts.included).toBe(7);
    expect(sample.counts.ordinary).toBe(3);
    expect(sample.counts.controls).toBe(4);
    expect(sample.counts.byControl["redundant-state"]).toBe(1);
    expect(sample.counts.byControl["avoidable-abstraction"]).toBe(1);
    expect(sample.counts.byControl["necessary-complexity"]).toBe(1);
    expect(sample.counts.byControl["style-only"]).toBe(1);
    const withSimplified = sample.cases.filter((c) => c.simplified !== null);
    expect(withSimplified).toHaveLength(4);
  });

  it("excludes and reports missing, malformed, duplicate and invalid-timestamp cases", () => {
    const valid = rawControlCases()[0];
    if (valid === undefined) throw new Error("expected synthetic case");
    const sample = selectSample([
      { ...valid, id: "missing-diff", diff: "" },
      { ...valid, id: "bad-diff", diff: "@@ not-a-hunk @@\n+oops\n" },
      { ...valid, id: "bad-frozen-at", frozenAt: "not-a-timestamp" },
      {
        ...valid,
        id: "bad-prior-at",
        priorConclusions: [
          { reviewer: "rev", body: "ok", at: "not-a-timestamp" },
        ],
      },
      { ...valid, id: "missing-facts", establishedFacts: null },
      { ...valid, id: "missing-guarantees", guarantees: null },
      { ...valid, id: "missing-narrative", authorNarrative: "" },
      { ...valid, id: "unknown-control", controlKind: "mystery" },
      { ...valid, id: "bad-simplified", simplified: { head: "", diff: "" } },
      { ...valid, id: "dup-case" },
      { ...valid, id: "dup-case" },
    ]);
    expect(sample.cases).toEqual([]);
    expect(sample.counts.excluded).toBe(11);
    const codes = new Map(sample.missing.map((m) => [m.case, m.code]));
    expect(codes.get("missing-diff")).toBe("missing-diff");
    expect(codes.get("bad-diff")).toBe("malformed-diff");
    expect(codes.get("bad-frozen-at")).toBe("missing-frozen-at");
    expect(codes.get("bad-prior-at")).toBe("malformed-context");
    expect(codes.get("missing-facts")).toBe("missing-established-facts");
    expect(codes.get("missing-guarantees")).toBe("missing-guarantees");
    expect(codes.get("missing-narrative")).toBe("missing-author-narrative");
    expect(codes.get("unknown-control")).toBe("invalid-control-kind");
    expect(codes.get("bad-simplified")).toBe("malformed-simplified-artifact");
    expect(
      sample.missing.filter((m) => m.code === "duplicate-case").length,
    ).toBe(2);
  });
});

describe("extractFileLines", () => {
  it("extracts added and removed line numbers on multi-file diffs even without diff --git headers", () => {
    const diff = [
      "--- a/src/first.ts",
      "+++ b/src/first.ts",
      "@@ -1,2 +1,2 @@",
      " export const a = 1;",
      "-export const b = 2;",
      "+export const b = 3;",
      "--- a/src/second.ts",
      "+++ b/src/second.ts",
      "@@ -1,2 +1,3 @@",
      " export function run() {",
      "+  return writeFileSync('x', 'y');",
      " }",
    ].join("\n");
    const lines = extractFileLines(diff);
    expect(lines.get("src/first.ts")?.removed).toEqual([
      { number: 2, text: "export const b = 2;" },
    ]);
    expect(lines.get("src/first.ts")?.added).toEqual([
      { number: 2, text: "export const b = 3;" },
    ]);
    expect(lines.get("src/second.ts")?.added).toEqual([
      { number: 2, text: "  return writeFileSync('x', 'y');" },
    ]);
  });
});
