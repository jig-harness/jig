/**
 * Tests for unlabeled shuffling, independent grading, guarantee rejection
 * (including grader contradictions), shorter-diff-only refusal, model-proxy
 * vs measured human comprehension separation, cost/latency limits, duplicate
 * verdicts, and decision outcomes.
 */
import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import { readExplanations, readFindings } from "./findings.ts";
import { gradeStudy, readAttempts, readLimits } from "./grade.ts";
import { freshReaderPacket } from "./packet.ts";
import { buildScenario, buildTrialWarrantedData } from "./scenarios.ts";
import { buildGradingPacket } from "./shuffle.ts";

describe("scenarios and grading", () => {
  it("warrants a broader trial when positive controls and ordinary cases pass without lost guarantees or extra explanation errors", () => {
    const input = buildScenario("trial-warranted");
    expect(input.graded.outcome).toBe("warrant-broader-trial");
    expect(input.graded.ordinary.validAdditions).toBe(2);
    expect(input.graded.ordinary.lostGuaranteesSelfReview).toBe(0);
    expect(input.graded.ordinary.falseAlarmsIntroduced).toBe(0);
    expect(input.graded.controls.positiveControlsCaught).toBe(2);
    expect(input.graded.controls.negativeControlsViolated).toBe(0);
    expect(input.graded.controls.tally.falseAlarmsAvoided).toBe(1);
    // Model proxy and human comprehension remain strictly separated.
    expect(input.graded.comprehension.modelProxy.readers).toBe(1);
    expect(input.graded.comprehension.human.readers).toBe(1);
    expect(input.graded.comprehension.hasMeasuredHumanComprehension).toBe(true);
    expect(input.graded.comprehension.modelProxy.baseline.incomplete).toBe(1);
    expect(input.graded.comprehension.modelProxy.simplified.incomplete).toBe(0);
    expect(input.graded.humanTrialNote).toBeNull();
  });

  it("leaves ordinary review alone when self-review discards a guarantee or raises style-only false alarms", () => {
    const input = buildScenario("lost-guarantee");
    expect(input.graded.outcome).toBe("leave-ordinary-review-alone");
    expect(
      input.graded.ordinary.lostGuaranteesSelfReview +
        input.graded.controls.tally.lostGuaranteesSelfReview,
    ).toBeGreaterThan(0);
    expect(input.graded.controls.negativeControlsViolated).toBe(2);
    expect(input.graded.comprehension.hasMeasuredHumanComprehension).toBe(
      false,
    );
  });

  it("withholds judgement and reports missing evidence when required evidence, packets, attempts or verdicts are missing", () => {
    const input = buildScenario("withheld");
    expect(input.graded.outcome).toBe("withhold-judgement");
    expect(input.sample.missing.length).toBeGreaterThan(0);
    expect(input.explanationProblems.length).toBeGreaterThan(0);
    expect(input.graded.incomplete.length).toBeGreaterThan(0);
    expect(input.graded.verdicts.missing).toBeGreaterThan(0);
  });

  it("refuses valid-simplification credit when a grader contradicts a changed guarantee or style-only finding", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, freshReaderPacket(c)]),
    );

    const badFindings = [
      ...data.rawFindings,
      {
        case: "ctrl-necessary-complexity",
        arm: "self-review",
        lens: "LENS-001@1",
        file: "src/transfer.ts",
        line: 8,
        severity: "WARNING",
        category: "redundant-state",
        burden: "Writes a pre-call marker.",
        alternative: "Drop marker for a shorter diff.",
        evidence: ["src/transfer.ts:8"],
        guaranteeChecks: {
          behaviour: { status: "preserved", note: "Happy path unchanged." },
          recovery: {
            status: "changed",
            note: "Drops crash-recovery idempotency guard.",
          },
          observability: { status: "preserved", note: "Done marker stays." },
          performance: { status: "not-applicable", note: "Single call." },
        },
        diffDeltaLines: -5,
      },
    ];
    const parsedFindings = readFindings(badFindings, cases, packets);
    const parsedExplanations = readExplanations(
      data.rawExplanations,
      cases,
      packets,
    );
    const packet = buildGradingPacket(
      parsedFindings.findings,
      parsedExplanations.explanations,
      cases,
      1,
    );
    // Grader mistakenly labels EVERY simplification entry valid-simplification!
    const overlyGenerousVerdicts = [
      ...packet.simplifications.map((e) => ({
        id: e.id,
        verdict: "valid-simplification",
        evidence: "Shorter diff.",
      })),
      ...packet.comprehensions.map((e) => ({
        id: e.id,
        verdict: "accurate",
        evidence: "Matches established fact.",
      })),
    ];
    const { attempts, onExcluded } = readAttempts(
      data.rawAttempts,
      cases,
      new Set(),
    );
    const graded = gradeStudy(
      sample,
      parsedExplanations.explanations,
      packet,
      overlyGenerousVerdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
    );

    expect(graded.verdicts.contradictions.length).toBeGreaterThanOrEqual(2);
    expect(graded.controls.tally.lostGuaranteesSelfReview).toBe(1);
    expect(graded.outcome).toBe("leave-ordinary-review-alone");
  });

  it("warns when only model-proxy readers were observed and withholds when cost exceeds limits or verdicts duplicate", () => {
    const data = buildTrialWarrantedData();
    const proxyOnly = data.rawExplanations.filter(
      (e) => e.readerKind === "model-proxy",
    );
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, freshReaderPacket(c)]),
    );
    const parsedFindings = readFindings(data.rawFindings, cases, packets);
    const parsedExplanations = readExplanations(proxyOnly, cases, packets);
    const packet = buildGradingPacket(
      parsedFindings.findings,
      parsedExplanations.explanations,
      cases,
      1,
    );
    const { attempts, onExcluded } = readAttempts(
      data.rawAttempts,
      cases,
      new Set(),
    );

    const proxyGraded = gradeStudy(
      sample,
      parsedExplanations.explanations,
      packet,
      data.rawVerdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
    );
    expect(proxyGraded.outcome).toBe("warrant-broader-trial");
    expect(proxyGraded.comprehension.hasMeasuredHumanComprehension).toBe(false);
    expect(proxyGraded.humanTrialNote).toContain("model-proxy");

    // Duplicate verdict + cost overrun -> withhold-judgement.
    const dupVerdicts = [
      ...data.rawVerdicts,
      ...(data.rawVerdicts[0] ? [data.rawVerdicts[0]] : []),
    ];
    const tightLimits = readLimits({ ...data.limits, maxCost: 0.01 });
    const withheld = gradeStudy(
      sample,
      parsedExplanations.explanations,
      packet,
      dupVerdicts,
      attempts,
      onExcluded,
      tightLimits,
    );
    expect(withheld.outcome).toBe("withhold-judgement");
    expect(withheld.checks.costWithin).toBe(false);
    expect(withheld.verdicts.duplicates).toBe(1);
  });
});
