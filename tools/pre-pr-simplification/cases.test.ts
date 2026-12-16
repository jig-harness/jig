/**
 * Tests for frozen case selection, missing-evidence reporting, control
 * classification, and unified-diff line extraction for lens triggers.
 */
import { describe, expect, it } from "bun:test";
import { extractFileLines, selectSample } from "./cases.ts";
import { rawControlCases } from "./synthetic.ts";

describe("selectSample", () => {
  it("keeps all four control kinds separate from ordinary cases", () => {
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
  });

  it("excludes and reports cases with missing or malformed evidence", () => {
    const valid = rawControlCases()[0];
    if (valid === undefined) throw new Error("expected synthetic case");
    const sample = selectSample([
      { ...valid, id: "missing-diff", diff: "" },
      { ...valid, id: "bad-diff", diff: "@@ not-a-hunk @@\n+oops\n" },
      { ...valid, id: "missing-facts", establishedFacts: null },
      { ...valid, id: "missing-guarantees", guarantees: null },
      { ...valid, id: "missing-narrative", authorNarrative: "" },
      { ...valid, id: "unknown-control", controlKind: "mystery" },
      { ...valid, id: "dup-case" },
      { ...valid, id: "dup-case" },
    ]);
    expect(sample.cases).toEqual([]);
    expect(sample.counts.excluded).toBe(8);
    const codes = new Map(sample.missing.map((m) => [m.case, m.code]));
    expect(codes.get("missing-diff")).toBe("missing-diff");
    expect(codes.get("bad-diff")).toBe("malformed-diff");
    expect(codes.get("missing-facts")).toBe("missing-established-facts");
    expect(codes.get("missing-guarantees")).toBe("missing-guarantees");
    expect(codes.get("missing-narrative")).toBe("missing-author-narrative");
    expect(codes.get("unknown-control")).toBe("invalid-control-kind");
    expect(
      sample.missing.filter((m) => m.code === "duplicate-case").length,
    ).toBe(2);
  });
});

describe("extractFileLines", () => {
  it("extracts added and removed line numbers even when context lines are present", () => {
    const diff = [
      "diff --git a/src/worker.ts b/src/worker.ts",
      "--- a/src/worker.ts",
      "+++ b/src/worker.ts",
      "@@ -1,3 +1,4 @@",
      " export function run() {",
      "-  return oldStep();",
      "+  const index = writeFile('completed.json', 'ok');",
      "+  return newStep(index);",
      " }",
    ].join("\n");
    const lines = extractFileLines(diff);
    const worker = lines.get("src/worker.ts");
    expect(worker).toBeDefined();
    expect(worker?.removed).toEqual([
      { number: 2, text: "  return oldStep();" },
    ]);
    expect(worker?.added).toEqual([
      { number: 2, text: "  const index = writeFile('completed.json', 'ok');" },
      { number: 3, text: "  return newStep(index);" },
    ]);
  });
});
