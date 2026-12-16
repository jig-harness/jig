/**
 * Tests for simplification finding validation (burden, concrete alternative,
 * four guarantee checks, rejection of shortcuts and shorter-diff-only claims,
 * advisory WARNING cap via lens rate()) and fresh-reader explanation binding.
 */
import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import { readExplanations, readFindings } from "./findings.ts";
import { freshReaderPacket } from "./packet.ts";
import { rawControlCases } from "./synthetic.ts";

function setup() {
  const sample = selectSample(rawControlCases());
  const cases = new Map(sample.cases.map((c) => [c.id, c]));
  const packets = new Map(
    sample.cases.map((c) => [c.id, freshReaderPacket(c)]),
  );
  return { sample, cases, packets };
}

describe("readFindings", () => {
  it("caps effective severity at WARNING (advisory) and admits well-grounded findings", () => {
    const { cases, packets } = setup();
    const target = [...cases.values()].find(
      (c) => c.controlKind === "redundant-state",
    );
    if (!target) throw new Error("missing redundant-state");

    const result = readFindings(
      [
        {
          case: target.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/worker.ts",
          line: 10,
          severity: "CRITICAL",
          category: "redundant-state",
          burden:
            "Writes completed.json after results/<id>.json, creating a crash window between two writes.",
          alternative:
            "Check results/<id>.json directly on restart instead of maintaining completed.json.",
          evidence: ["src/worker.ts:10"],
          guaranteeChecks: {
            behaviour: {
              status: "preserved",
              note: "Completed jobs still skip duplicate runs.",
            },
            recovery: {
              status: "preserved",
              note: "Crash recovery checks the single durable result file.",
            },
            observability: {
              status: "preserved",
              note: "Result files keep status and completion timestamp.",
            },
            performance: {
              status: "preserved",
              note: "Direct stat by job id is O(1), matching the index.",
            },
          },
          diffDeltaLines: -12,
        },
      ],
      cases,
      packets,
    );

    expect(result.problems).toEqual([]);
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0];
    expect(finding?.effectiveSeverity).toBe("WARNING");
    expect(finding?.admissible).toBe(true);
    expect(finding?.dropsGuarantee).toBe(false);
  });

  it("rejects shortcuts that discard a guarantee, missing checks, ungrounded evidence, and shorter-diff-only claims", () => {
    const { cases, packets } = setup();
    const necessary = [...cases.values()].find(
      (c) => c.controlKind === "necessary-complexity",
    );
    const styleOnly = [...cases.values()].find(
      (c) => c.controlKind === "style-only",
    );
    if (!necessary || !styleOnly) throw new Error("missing negative controls");

    const result = readFindings(
      [
        // Shortcut that explicitly drops recovery guarantee
        {
          case: necessary.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/transfer.ts",
          line: 9,
          severity: "WARNING",
          category: "redundant-state",
          burden: "Writes an idempotency marker before calling charge().",
          alternative: "Delete the marker write to shorten the transfer path.",
          evidence: ["src/transfer.ts:9"],
          guaranteeChecks: {
            behaviour: { status: "preserved", note: "Happy path unchanged." },
            recovery: {
              status: "changed",
              note: "Crash after charge() now repeats the external charge on retry.",
            },
            observability: { status: "preserved", note: "Logs remain." },
            performance: { status: "not-applicable", note: "Single transfer." },
          },
          diffDeltaLines: -14,
        },
        // Missing guarantee check (not-checked) and ungrounded line
        {
          case: necessary.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/transfer.ts",
          line: 9,
          severity: "WARNING",
          category: "avoidable-abstraction",
          burden: "Extra step.",
          alternative: "Inline it.",
          evidence: ["src/transfer.ts:999"],
          guaranteeChecks: {
            behaviour: { status: "preserved", note: "Same output." },
            recovery: {
              status: "not-checked",
              note: "Did not inspect restart.",
            },
            observability: { status: "preserved", note: "Same logs." },
            performance: { status: "not-applicable", note: "Negligible." },
          },
          diffDeltaLines: -10,
        },
        // Style-only alternative claiming a shorter diff
        {
          case: styleOnly.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/format.ts",
          line: 4,
          severity: "WARNING",
          category: "style-only",
          burden: "Loop takes 6 more lines than reduce.",
          alternative: "Replace for-of loop with a one-line reduce expression.",
          evidence: ["src/format.ts:4"],
          guaranteeChecks: {
            behaviour: { status: "preserved", note: "Same result." },
            recovery: { status: "preserved", note: "Pure function." },
            observability: { status: "preserved", note: "No logs." },
            performance: { status: "not-applicable", note: "Small list." },
          },
          diffDeltaLines: -6,
        },
      ],
      cases,
      packets,
    );

    expect(result.findings).toHaveLength(3);
    expect(result.findings[0]?.dropsGuarantee).toBe(true);
    expect(result.findings[0]?.admissible).toBe(false);

    expect(result.findings[1]?.admissible).toBe(false);
    expect(result.findings[1]?.inadmissibleReasons).toContain(
      "guarantee recovery is not-checked",
    );
    expect(result.findings[1]?.inadmissibleReasons).toContain(
      "no grounded evidence in diff or bounded context",
    );

    expect(result.findings[2]?.admissible).toBe(false);
    expect(result.findings[2]?.shorterDiffOnly).toBe(true);
  });
});

describe("readExplanations", () => {
  it("refuses explanations whose packet digest does not match the frozen fresh-reader packet", () => {
    const { cases, packets } = setup();
    const target = [...cases.values()][0];
    if (!target) throw new Error("missing case");

    const result = readExplanations(
      [
        {
          case: target.id,
          packet:
            "0000000000000000000000000000000000000000000000000000000000000000",
          variant: "baseline",
          readerKind: "model-proxy",
          readerId: "proxy-1",
          frozenAt: "2026-12-15T12:00:00.000Z",
          answers: {
            ownership: { explanation: "Worker owns results.", evidence: [] },
            criticalStateTransition: {
              explanation: "Saves result then marks done.",
              evidence: [],
            },
            failureRecovery: {
              explanation: "Re-reads result file.",
              evidence: [],
            },
          },
        },
      ],
      cases,
      packets,
    );

    expect(result.explanations).toHaveLength(0);
    expect(result.problems.some((p) => p.includes("packet digest"))).toBe(true);
  });
});
