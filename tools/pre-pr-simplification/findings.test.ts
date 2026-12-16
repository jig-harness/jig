/**
 * Tests for simplification finding validation (burden, concrete alternative,
 * four guarantee checks including declared performance constraints, rejection
 * of shortcuts and shorter-diff-only claims, advisory WARNING cap via lens
 * rate()) and fresh-reader explanation binding (baseline and simplified
 * digests plus strict timestamp validation).
 */
import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import { readExplanations, readFindings } from "./findings.ts";
import { buildCasePackets } from "./packet.ts";
import { rawControlCases } from "./synthetic.ts";

function setup() {
  const sample = selectSample(rawControlCases());
  const cases = new Map(sample.cases.map((c) => [c.id, c]));
  const packets = new Map(sample.cases.map((c) => [c.id, buildCasePackets(c)]));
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
          line: 9,
          severity: "CRITICAL",
          category: "redundant-state",
          burden:
            "Writes completed.json after results/<id>.json, creating a crash window between two writes.",
          alternative:
            "Check results/<id>.json directly on restart instead of maintaining completed.json.",
          evidence: ["src/worker.ts:9"],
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
          diffDeltaLines: -5,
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

  it("rejects shortcuts discarding guarantees, missing checks, not-applicable performance when constrained, ungrounded evidence, and style-only claims", () => {
    const { cases, packets } = setup();
    const redundant = [...cases.values()].find(
      (c) => c.controlKind === "redundant-state",
    );
    const necessary = [...cases.values()].find(
      (c) => c.controlKind === "necessary-complexity",
    );
    const styleOnly = [...cases.values()].find(
      (c) => c.controlKind === "style-only",
    );
    if (!redundant || !necessary || !styleOnly) {
      throw new Error("missing control cases");
    }

    const result = readFindings(
      [
        {
          case: necessary.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/transfer.ts",
          line: 8,
          severity: "WARNING",
          category: "redundant-state",
          burden: "Writes an idempotency marker before calling sendExternal().",
          alternative: "Delete the marker write to shorten the transfer path.",
          evidence: ["src/transfer.ts:8"],
          guaranteeChecks: {
            behaviour: { status: "preserved", note: "Happy path unchanged." },
            recovery: {
              status: "changed",
              note: "Crash after sendExternal() now repeats the external charge on retry.",
            },
            observability: { status: "preserved", note: "Logs remain." },
            performance: { status: "not-applicable", note: "Single transfer." },
          },
          diffDeltaLines: -5,
        },
        {
          case: redundant.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/worker.ts",
          line: 9,
          severity: "WARNING",
          category: "redundant-state",
          burden: "Extra index.",
          alternative: "Drop it.",
          evidence: ["src/worker.ts:999"],
          guaranteeChecks: {
            behaviour: { status: "preserved", note: "Same output." },
            recovery: { status: "not-checked", note: "Did not inspect." },
            observability: { status: "preserved", note: "Same logs." },
            // redundant-state declares a performance constraint!
            performance: { status: "not-applicable", note: "Skipped." },
          },
          diffDeltaLines: -5,
        },
        {
          case: styleOnly.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/format.ts",
          line: 3,
          severity: "WARNING",
          category: "style-only",
          burden: "Loop takes 6 more lines than reduce.",
          alternative: "Replace for-of loop with a one-line reduce expression.",
          evidence: ["src/format.ts:3"],
          guaranteeChecks: {
            behaviour: { status: "preserved", note: "Same result." },
            recovery: { status: "preserved", note: "Pure function." },
            observability: { status: "preserved", note: "No logs." },
            performance: { status: "preserved", note: "Single pass." },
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
    expect(result.findings[1]?.inadmissibleReasons).toContain(
      "guarantee performance marked not-applicable despite declared performance constraints",
    );

    expect(result.findings[2]?.admissible).toBe(false);
    expect(result.findings[2]?.shorterDiffOnly).toBe(true);
  });

  it("rejects invalid severities and self-review findings without a lens", () => {
    const { cases, packets } = setup();
    const target = [...cases.values()].find(
      (c) => c.controlKind === "redundant-state",
    );
    if (!target) throw new Error("missing redundant-state");
    const base = {
      case: target.id,
      arm: "self-review",
      file: "src/worker.ts",
      line: 9,
      category: "redundant-state",
      burden: "Extra durable index.",
      alternative: "Read the durable result directly.",
      evidence: ["src/worker.ts:9"],
      guaranteeChecks: {
        behaviour: { status: "preserved", note: "Same result." },
        recovery: { status: "preserved", note: "Recovery reads result." },
        observability: { status: "preserved", note: "Result remains." },
        performance: { status: "preserved", note: "Constant lookup." },
      },
    };
    const result = readFindings(
      [
        { ...base, severity: "INVALID", lens: "LENS-001@1" },
        { ...base, severity: "WARNING" },
      ],
      cases,
      packets,
    );
    expect(result.findings).toEqual([]);
    expect(result.problems).toContain(
      "finding row 1 (case-01): severity must be one of CRITICAL, WARNING, INFO",
    );
    expect(result.problems).toContain(
      "finding row 2 (case-01): self-review findings require a lens",
    );
    expect(result.invalidCases).toEqual([target.id]);
  });
});

describe("readExplanations", () => {
  it("refuses mismatched packet digests, invalid frozenAt timestamps, and simplified variants without simplified snapshots", () => {
    const { cases, packets } = setup();
    const withSimp = cases.get("case-01");
    const withoutSimp = cases.get("case-03");
    if (!withSimp || !withoutSimp) throw new Error("missing cases");
    const cpWith = packets.get(withSimp.id);
    const cpWithout = packets.get(withoutSimp.id);
    if (!cpWith || !cpWithout) throw new Error("missing packets");

    const answers = {
      ownership: { explanation: "Owns files.", evidence: [] },
      criticalStateTransition: { explanation: "Writes state.", evidence: [] },
      failureRecovery: { explanation: "Re-reads state.", evidence: [] },
    };

    const result = readExplanations(
      [
        {
          case: withSimp.id,
          packet: "0".repeat(64),
          variant: "baseline",
          readerKind: "model-proxy",
          readerId: "proxy-1",
          frozenAt: "2026-12-15T12:00:00.000Z",
          answers,
        },
        {
          case: withSimp.id,
          packet: cpWith.baseline.id,
          variant: "baseline",
          readerKind: "model-proxy",
          readerId: "proxy-1",
          frozenAt: "not-a-date",
          answers,
        },
        // Passing baseline digest for simplified variant must be refused!
        {
          case: withSimp.id,
          packet: cpWith.baseline.id,
          variant: "simplified",
          readerKind: "human",
          readerId: "h-1",
          frozenAt: "2026-12-15T12:00:00.000Z",
          answers,
        },
        // Simplified variant on a case with no simplified artifact must be refused!
        {
          case: withoutSimp.id,
          packet: cpWithout.baseline.id,
          variant: "simplified",
          readerKind: "human",
          readerId: "h-1",
          frozenAt: "2026-12-15T12:00:00.000Z",
          answers,
        },
      ],
      cases,
      packets,
    );

    expect(result.explanations).toHaveLength(0);
    expect(result.problems).toHaveLength(4);
    expect(result.problems[0]).toContain("packet digest");
    expect(result.problems[1]).toContain("frozenAt");
    expect(result.problems[2]).toContain("simplified fresh-reader packet");
    expect(result.problems[3]).toContain("no simplified artifact snapshot");
  });
});
