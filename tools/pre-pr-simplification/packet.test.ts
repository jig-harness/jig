/**
 * Tests for packet isolation (withholding author narrative, prior reviewer
 * conclusions, control labels, and ground truth from the fresh reader) and
 * integration with Jig's review lens contract.
 */
import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import {
  freshReaderPacket,
  loadStudyLens,
  ordinaryReviewView,
  selfReviewLensView,
} from "./packet.ts";
import { rawControlCases } from "./synthetic.ts";

describe("freshReaderPacket", () => {
  it("withholds author narrative, prior conclusions, issue, control kind and ground truth", () => {
    const sample = selectSample(rawControlCases());
    const target = sample.cases.find(
      (c) => c.controlKind === "redundant-state",
    );
    if (target === undefined) throw new Error("missing redundant-state case");

    const basePacket = freshReaderPacket(target);
    const serial = JSON.stringify(basePacket);

    expect(serial).not.toContain(target.authorNarrative);
    expect(serial).not.toContain(target.establishedFacts.ownership);
    expect(serial).not.toContain(target.issue.text);
    for (const prior of target.priorConclusions) {
      expect(serial).not.toContain(prior.body);
    }
    expect(basePacket.excluded).toContain("authorNarrative");
    expect(basePacket.excluded).toContain("priorConclusions");
    expect(basePacket.excluded).toContain("controlKind");
    expect(basePacket.excluded).toContain("establishedFacts");
    expect(basePacket.questions.map((q) => q.key)).toEqual([
      "ownership",
      "criticalStateTransition",
      "failureRecovery",
    ]);

    // Changing withheld fields must not alter the packet digest.
    const altered = freshReaderPacket({
      ...target,
      authorNarrative: "Completely different PR story",
      priorConclusions: [
        {
          reviewer: "other-reviewer",
          body: "Earlier reviewer thought this was fine",
          atMs: 1_765_792_800_000,
        },
      ],
      issue: {
        text: "Changed issue prompt",
        acceptanceCriteria: ["Different AC"],
      },
      controlKind: "ordinary",
    });
    expect(altered.id).toBe(basePacket.id);
  });

  it("changes the packet digest when the artifact or local explanation changes and reports truncated context", () => {
    const sample = selectSample(rawControlCases());
    const target = sample.cases[0];
    if (target === undefined) throw new Error("missing case");

    const p1 = freshReaderPacket(target);
    const p2 = freshReaderPacket({
      ...target,
      localExplanation: [
        ...target.localExplanation,
        { path: "docs/theory.md", text: "Extra recovery explanation." },
      ],
    });
    expect(p2.id).not.toBe(p1.id);

    const truncated = freshReaderPacket(target, {
      contextLines: 10,
      contextBytes: 24,
    });
    expect(truncated.missing.some((m) => m.includes("truncated"))).toBe(true);
  });
});

describe("review lens contract integration", () => {
  it("loads LENS-001 through parseLens and selects it for simplification controls", () => {
    const { lens, text } = loadStudyLens();
    expect(lens.id).toBe("LENS-001");
    expect(lens.version).toBe(1);
    expect(lens.source).toBe("repository");
    expect(lens.evidence).toBe("burden-alternative-and-guarantees");

    const sample = selectSample(rawControlCases());
    const redundant = sample.cases.find(
      (c) => c.controlKind === "redundant-state",
    );
    const abstraction = sample.cases.find(
      (c) => c.controlKind === "avoidable-abstraction",
    );
    if (!redundant || !abstraction) throw new Error("missing control cases");

    const ordinary = ordinaryReviewView(redundant);
    expect(ordinary.authorNarrative).toBe(redundant.authorNarrative);

    const view1 = selfReviewLensView(redundant, lens, text);
    expect(view1.lensSelected).toBe(true);
    expect(view1.brief).toContain("LENS-001@1");
    expect(view1.brief).toContain("burden-alternative-and-guarantees");

    const view2 = selfReviewLensView(abstraction, lens, text);
    expect(view2.lensSelected).toBe(true);
  });
});
