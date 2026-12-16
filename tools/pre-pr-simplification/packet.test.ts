/**
 * Tests for packet isolation (withholding raw case IDs, author narrative,
 * prior reviewer conclusions, control labels, and ground truth from the fresh
 * reader), distinct simplified-artifact packets, and integration with Jig's
 * review lens contract.
 */
import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import {
  buildCasePackets,
  freshReaderPacket,
  loadStudyLens,
  ordinaryReviewView,
  selfReviewLensView,
} from "./packet.ts";
import { rawControlCases } from "./synthetic.ts";

describe("freshReaderPacket", () => {
  it("withholds raw case id, author narrative, prior conclusions, issue, control kind and ground truth", () => {
    const raw = rawControlCases();
    // Give the case a deliberately descriptive ID to verify opaque masking.
    const descriptive = { ...raw[0], id: "pr-99-redundant-state-secret" };
    const sample = selectSample([descriptive]);
    const target = sample.cases[0];
    if (target === undefined) throw new Error("missing case");

    const packets = buildCasePackets(target);
    const basePacket = packets.baseline;
    const serial = JSON.stringify(basePacket);

    expect(serial).not.toContain("pr-99-redundant-state-secret");
    expect(serial).not.toContain("redundant-state");
    expect(serial).not.toContain(target.authorNarrative);
    expect(serial).not.toContain(target.establishedFacts.ownership);
    expect(serial).not.toContain(target.issue.text);
    for (const prior of target.priorConclusions) {
      expect(serial).not.toContain(prior.body);
    }
    expect(basePacket.item).toMatch(/^item-[0-9a-f]{12}$/);
    expect(basePacket.excluded).toContain("rawCaseId");
    expect(basePacket.excluded).toContain("authorNarrative");
    expect(basePacket.excluded).toContain("priorConclusions");
    expect(basePacket.excluded).toContain("controlKind");
    expect(basePacket.excluded).toContain("establishedFacts");
    expect(basePacket.questions.map((q) => q.key)).toEqual([
      "ownership",
      "criticalStateTransition",
      "failureRecovery",
    ]);

    // Simplified artifact produces a distinct packet digest.
    expect(packets.simplified).not.toBeNull();
    expect(packets.simplified?.id).not.toBe(basePacket.id);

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
  it("loads LENS-001 through parseLens, selects it for simplification controls, and masks raw case IDs in the brief", () => {
    const { lens, text } = loadStudyLens();
    expect(lens.id).toBe("LENS-001");
    expect(lens.version).toBe(1);
    expect(lens.source).toBe("repository");
    expect(lens.evidence).toBe("burden-alternative-and-guarantees");

    const raw = rawControlCases();
    const descriptive = { ...raw[0], id: "pr-77-redundant-state" };
    const sample = selectSample([descriptive, ...raw.slice(1)]);
    const redundant = sample.cases[0];
    const abstraction = sample.cases.find(
      (c) => c.controlKind === "avoidable-abstraction",
    );
    if (!redundant || !abstraction) throw new Error("missing control cases");

    const ordinary = ordinaryReviewView(redundant);
    expect(ordinary.authorNarrative).toBe(redundant.authorNarrative);
    expect(ordinary.missing).toEqual([]);

    const view1 = selfReviewLensView(redundant, lens, text);
    expect(view1.lensSelected).toBe(true);
    expect(view1.brief).toContain("LENS-001@1");
    expect(view1.brief).toContain("burden-alternative-and-guarantees");
    expect(view1.brief).not.toContain("pr-77-redundant-state");

    const view2 = selfReviewLensView(abstraction, lens, text);
    expect(view2.lensSelected).toBe(true);
  });
});
