/**
 * Tests for unlabeled grading packets: merging equivalent findings across
 * arms, stripping arm/controlKind/readerKind from the grader view, and
 * deterministic seeded shuffling.
 */
import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import { readExplanations, readFindings } from "./findings.ts";
import { freshReaderPacket } from "./packet.ts";
import { buildGradingPacket, graderView } from "./shuffle.ts";
import { FROZEN_AT, rawControlCases } from "./synthetic.ts";

describe("buildGradingPacket and graderView", () => {
  it("merges equivalent findings across arms and strips arm, controlKind and readerKind from the grader view", () => {
    const sample = selectSample(rawControlCases());
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, freshReaderPacket(c)]),
    );
    const target = sample.cases.find(
      (c) => c.controlKind === "redundant-state",
    );
    if (!target) throw new Error("missing redundant-state case");
    const packet = packets.get(target.id);
    if (!packet) throw new Error("missing packet");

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
          packet: packet.id,
          variant: "baseline",
          readerKind: "human",
          readerId: "maintainer-1",
          frozenAt: FROZEN_AT,
          answers: {
            ownership: {
              explanation: "finishJob owns both files.",
              evidence: [],
            },
            criticalStateTransition: {
              explanation: "Writes result then index.",
              evidence: [],
            },
            failureRecovery: {
              explanation: "Files diverge on mid-write crash.",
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
    expect(serialized).not.toContain('"arm"');
    expect(serialized).not.toContain('"controlKind"');
    expect(serialized).not.toContain('"readerKind"');
    expect(serialized).not.toContain("self-review");
    expect(serialized).not.toContain("maintainer-1");
    expect(view.comprehensions).toHaveLength(3);
  });

  it("shuffles deterministically for the same seed and permutes for a different seed", () => {
    const sample = selectSample(rawControlCases());
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, freshReaderPacket(c)]),
    );
    const rawExplanations = sample.cases.map((c) => ({
      case: c.id,
      packet: packets.get(c.id)?.id,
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
