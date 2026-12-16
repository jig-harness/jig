/**
 * Tests for unlabeled grading packets: merging equivalent findings across
 * arms, keeping disagreeing guarantee checks and same-arm duplicates apart,
 * stripping raw case IDs/arm/controlKind/readerKind, pairing simplified
 * explanations with simplified established facts, and deterministic shuffling.
 */
import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import { readExplanations, readFindings } from "./findings.ts";
import { buildCasePackets } from "./packet.ts";
import { buildGradingPacket, graderView } from "./shuffle.ts";
import { FROZEN_AT, rawControlCases } from "./synthetic.ts";

describe("buildGradingPacket and graderView", () => {
  it("merges equivalent cross-arm findings, strips raw case IDs/labels, and uses simplified established facts for simplified explanations", () => {
    const raw = rawControlCases();
    const descriptive = { ...raw[0], id: "ctrl-redundant-state-leak-test" };
    const sample = selectSample([descriptive]);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const target = sample.cases[0];
    if (!target) throw new Error("missing target case");
    const cp = packets.get(target.id);
    if (!cp?.simplified) throw new Error("missing packets");

    const checks = {
      behaviour: { status: "preserved", note: "Same behaviour." },
      recovery: { status: "preserved", note: "Same recovery." },
      observability: { status: "preserved", note: "Same logs." },
      performance: { status: "preserved", note: "O(1) stat." },
    };

    const findings = readFindings(
      [
        {
          case: target.id,
          arm: "ordinary",
          lens: null,
          file: "src/worker.ts",
          line: 9,
          severity: "WARNING",
          category: "redundant-state",
          burden: "Maintains completed.json beside results.",
          alternative: "Read results directly.",
          evidence: ["src/worker.ts:6"],
          guaranteeChecks: checks,
          diffDeltaLines: -5,
        },
        {
          case: target.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/worker.ts",
          line: 9,
          severity: "WARNING",
          category: "redundant-state",
          burden: "  Maintains   completed.json beside results. ",
          alternative: "Read   results directly.",
          evidence: ["src/worker.ts:9"],
          guaranteeChecks: checks,
          diffDeltaLines: -5,
        },
      ],
      cases,
      packets,
    );
    const explanations = readExplanations(
      [
        {
          case: target.id,
          packet: cp.simplified.id,
          variant: "simplified",
          readerKind: "human",
          readerId: "maintainer-1",
          frozenAt: FROZEN_AT,
          answers: {
            ownership: { explanation: "Owns results only.", evidence: [] },
            criticalStateTransition: {
              explanation: "Single write.",
              evidence: [],
            },
            failureRecovery: {
              explanation: "No dual-write window.",
              evidence: [],
            },
          },
        },
      ],
      cases,
      packets,
    );

    const full = buildGradingPacket(
      findings.findings,
      explanations.explanations,
      cases,
      7,
    );
    expect(full.simplifications).toHaveLength(1);
    const entry = full.simplifications[0];
    expect(entry?.evidence).toEqual(["src/worker.ts:6", "src/worker.ts:9"]);
    const owner = entry ? full.simplificationOwners.get(entry.id) : undefined;
    expect(owner?.arms).toEqual(["ordinary", "self-review"]);

    const view = graderView(full);
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("ctrl-redundant-state-leak-test");
    expect(serialized).not.toContain("redundant-state");
    expect(serialized).not.toContain('"arm"');
    expect(serialized).not.toContain('"controlKind"');
    expect(serialized).not.toContain('"readerKind"');
    expect(serialized).not.toContain("self-review");
    expect(serialized).not.toContain("maintainer-1");
    expect(view.comprehensions).toHaveLength(3);
    const recoveryCheck = view.comprehensions.find(
      (c) => c.question === "failureRecovery",
    );
    expect(recoveryCheck?.establishedFact).toBe(
      target.simplified?.establishedFacts.failureRecovery,
    );
  });

  it("keeps disagreeing guarantee checks and same-arm duplicates separate without overwriting", () => {
    const sample = selectSample(rawControlCases());
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const target = cases.get("case-03");
    if (!target) throw new Error("missing case-03");

    const preserved = {
      behaviour: { status: "preserved", note: "Same." },
      recovery: { status: "preserved", note: "Same." },
      observability: { status: "preserved", note: "Same." },
      performance: { status: "not-applicable", note: "None." },
    };
    const dropped = {
      ...preserved,
      recovery: { status: "changed", note: "Drops idempotency guard." },
    };

    const findings = readFindings(
      [
        // Same-arm duplicate with different guarantee status (must stay separate)
        {
          case: target.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/transfer.ts",
          line: 8,
          severity: "WARNING",
          category: "redundant-state",
          burden: "Pre-call marker.",
          alternative: "Delete marker.",
          evidence: ["src/transfer.ts:8"],
          guaranteeChecks: dropped,
          diffDeltaLines: -5,
        },
        {
          case: target.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/transfer.ts",
          line: 8,
          severity: "WARNING",
          category: "redundant-state",
          burden: "Pre-call marker.",
          alternative: "Delete marker.",
          evidence: ["src/transfer.ts:8"],
          guaranteeChecks: preserved,
          diffDeltaLines: -5,
        },
        // Exact same-arm duplicate (must also stay separate, never overwritten)
        {
          case: target.id,
          arm: "self-review",
          lens: "LENS-001@1",
          file: "src/transfer.ts",
          line: 8,
          severity: "WARNING",
          category: "redundant-state",
          burden: "Pre-call marker.",
          alternative: "Delete marker.",
          evidence: ["src/transfer.ts:8"],
          guaranteeChecks: dropped,
          diffDeltaLines: -5,
        },
      ],
      cases,
      packets,
    );

    const full = buildGradingPacket(findings.findings, [], cases, 1);
    expect(full.simplifications).toHaveLength(3);
  });

  it("shuffles deterministically for the same seed and permutes for a different seed", () => {
    const sample = selectSample(rawControlCases());
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const rawExplanations = sample.cases.map((c) => ({
      case: c.id,
      packet: packets.get(c.id)?.baseline.id,
      variant: "baseline",
      readerKind: "model-proxy",
      readerId: "proxy-1",
      frozenAt: FROZEN_AT,
      answers: {
        ownership: { explanation: c.establishedFacts.ownership, evidence: [] },
        criticalStateTransition: {
          explanation: c.establishedFacts.criticalStateTransition,
          evidence: [],
        },
        failureRecovery: {
          explanation: c.establishedFacts.failureRecovery,
          evidence: [],
        },
      },
    }));
    const explanations = readExplanations(rawExplanations, cases, packets);
    const p1 = buildGradingPacket([], explanations.explanations, cases, 1);
    const p1Again = buildGradingPacket([], explanations.explanations, cases, 1);
    const p2 = buildGradingPacket([], explanations.explanations, cases, 99);
    expect(p1.comprehensions.map((e) => e.id)).toEqual(
      p1Again.comprehensions.map((e) => e.id),
    );
    expect(p1.comprehensions.map((e) => e.id)).not.toEqual(
      p2.comprehensions.map((e) => e.id),
    );
  });
});
