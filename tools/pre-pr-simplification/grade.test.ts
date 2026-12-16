/**
 * Tests for independent grading, guarantee rejection, negative-control
 * violation detection (including valid/incomplete findings on negative
 * controls), unpooled simplification vs comprehension unknown bounds,
 * unrecognized verdicts, model-proxy vs measured human comprehension
 * separation, cost/latency limits, and decision outcomes.
 */
import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import { readExplanations, readFindings } from "./findings.ts";
import {
  GradeInputError,
  gradeStudy,
  readAttempts,
  readLimits,
} from "./grade.ts";
import { buildCasePackets } from "./packet.ts";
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
    expect(input.graded.comprehension.modelProxy.readers).toBe(1);
    expect(input.graded.comprehension.human.readers).toBe(1);
    expect(input.graded.comprehension.hasMeasuredHumanComprehension).toBe(true);
    expect(
      input.graded.comprehension.modelProxy.controls.baseline.incomplete,
    ).toBe(1);
    expect(
      input.graded.comprehension.modelProxy.controls.simplified.incomplete,
    ).toBe(0);
    expect(input.graded.comprehension.modelProxy.paired.errorDelta).toBe(-1);
    expect(input.graded.humanTrialNote).toBeNull();
  });

  it("withholds a case with an invalid finding from the study result", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const findings = readFindings(
      data.rawFindings.map((row, index) =>
        index === 0 ? { ...row, severity: "INVALID" } : row,
      ),
      cases,
      packets,
    );
    const [invalidCase] = findings.invalidCases;
    if (invalidCase === undefined) throw new Error("missing invalid case");
    const explanations = readExplanations(data.rawExplanations, cases, packets);
    const packet = buildGradingPacket(
      findings.findings,
      explanations.explanations,
      cases,
      1,
    );
    const verdicts = [
      ...packet.simplifications.map((entry) => ({
        id: entry.id,
        verdict: "valid-simplification",
        evidence: "Graded.",
      })),
      ...packet.comprehensions.map((entry) => ({
        id: entry.id,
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
      explanations.explanations,
      packet,
      verdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
      findings.invalidCases,
    );

    expect(graded.incomplete).toContainEqual({
      case: invalidCase,
      reasons: ["invalid simplification finding"],
    });
    expect(graded.outcome).not.toBe("warrant-broader-trial");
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

  it("leaves ordinary review alone when self-review misses a positive control", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const findings = readFindings(
      data.rawFindings.filter((row) => row.case !== "case-01"),
      cases,
      packets,
    );
    const explanations = readExplanations(data.rawExplanations, cases, packets);
    const packet = buildGradingPacket(
      findings.findings,
      explanations.explanations,
      cases,
      1,
    );
    const verdicts = [
      ...packet.simplifications.map((entry) => ({
        id: entry.id,
        verdict: "valid-simplification",
        evidence: "Graded.",
      })),
      ...packet.comprehensions.map((entry) => ({
        id: entry.id,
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
      explanations.explanations,
      packet,
      verdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
    );
    expect(graded.controls.positiveControlsCaught).toBeLessThan(
      graded.controls.positiveControlsPresent,
    );
    expect(graded.outcome).toBe("leave-ordinary-review-alone");
  });

  it("withholds judgement and reports missing evidence when required evidence, packets, attempts or verdicts are missing", () => {
    const input = buildScenario("withheld");
    expect(input.graded.outcome).toBe("withhold-judgement");
    expect(input.sample.missing.length).toBeGreaterThan(0);
    expect(input.explanationProblems.length).toBeGreaterThan(0);
    expect(input.graded.incomplete.length).toBeGreaterThan(0);
    expect(input.graded.verdicts.missing).toBeGreaterThan(0);
    expect(input.graded.verdicts.unrecognized).toBe(0);
    expect(input.graded.verdicts.ignoredIncomplete).toBeGreaterThan(0);
  });

  it("withholds judgement when ordinary comprehension has no paired baseline and simplified readings", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const findings = readFindings(data.rawFindings, cases, packets);
    const explanations = readExplanations(
      data.rawExplanations.filter((row) => row.variant === "baseline"),
      cases,
      packets,
    );
    const packet = buildGradingPacket(
      findings.findings,
      explanations.explanations,
      cases,
      1,
    );
    const verdicts = [
      ...packet.simplifications.map((entry) => ({
        id: entry.id,
        verdict: "valid-simplification",
        evidence: "Graded.",
      })),
      ...packet.comprehensions.map((entry) => ({
        id: entry.id,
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
      explanations.explanations,
      packet,
      verdicts,
      attempts,
      onExcluded,
      readLimits({ ...data.limits, minValidAdditions: 0 }),
    );

    expect(graded.comprehension.modelProxy.ordinary.paired.pairedKeys).toBe(0);
    expect(graded.comprehension.human.ordinary.paired.pairedKeys).toBe(0);
    expect(graded.outcome).toBe("withhold-judgement");
    expect(graded.reasons).toContain(
      "complete paired ordinary-case comprehension coverage for valid simplification additions (0) is below the minimum (1)",
    );
  });

  it("withholds judgement when paired comprehension does not cover the ordinary sample", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const findings = readFindings(data.rawFindings, cases, packets);
    const explanations = readExplanations(
      data.rawExplanations.filter(
        (row) => !(row.case === "case-06" && row.variant === "simplified"),
      ),
      cases,
      packets,
    );
    const packet = buildGradingPacket(
      findings.findings,
      explanations.explanations,
      cases,
      1,
    );
    const verdicts = [
      ...packet.simplifications.map((entry) => ({
        id: entry.id,
        verdict: "valid-simplification",
        evidence: "Graded.",
      })),
      ...packet.comprehensions.map((entry) => ({
        id: entry.id,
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
      explanations.explanations,
      packet,
      verdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
    );

    expect(graded.comprehension.ordinaryPairedCases).toBe(1);
    expect(graded.comprehension.ordinaryValidAdditionPairedCases).toBe(1);
    expect(graded.outcome).toBe("withhold-judgement");
    expect(graded.reasons).toContain(
      "complete paired ordinary-case comprehension coverage for valid simplification additions (1) is below the minimum (2)",
    );
  });

  it("requires all comprehension questions for each counted valid addition", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const findings = readFindings(data.rawFindings, cases, packets);
    const explanations = readExplanations(data.rawExplanations, cases, packets);
    const packet = buildGradingPacket(
      findings.findings,
      explanations.explanations,
      cases,
      1,
    );
    const verdicts = [
      ...packet.simplifications.map((entry) => ({
        id: entry.id,
        verdict: "valid-simplification",
        evidence: "Graded.",
      })),
      ...packet.comprehensions.map((entry) => {
        const owner = packet.comprehensionOwners.get(entry.id);
        return {
          id: entry.id,
          verdict:
            owner?.case === "case-06" &&
            owner.variant === "simplified" &&
            owner.question !== "ownership"
              ? "unknown"
              : "accurate",
          evidence: "Matches established fact.",
        };
      }),
    ];
    const { attempts, onExcluded } = readAttempts(
      data.rawAttempts,
      cases,
      new Set(),
    );
    const graded = gradeStudy(
      sample,
      explanations.explanations,
      packet,
      verdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
    );

    expect(graded.comprehension.ordinaryPairedCases).toBe(1);
    expect(graded.comprehension.ordinaryValidAdditionPairedCases).toBe(1);
    expect(graded.outcome).toBe("withhold-judgement");
  });

  it("does not let control-case comprehension improvements mask ordinary-case regressions and handles between-subject fresh readers", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    // Assign a distinct fresh human reader to simplified readings so no reader
    // sees both baseline and simplified artifacts (between-subject design).
    const betweenSubjectExplanations = data.rawExplanations.map((row) =>
      row.readerKind === "human" && row.variant === "simplified"
        ? { ...row, readerId: "maintainer-2" }
        : row,
    );
    const parsedFindings = readFindings(data.rawFindings, cases, packets);
    const parsedExplanations = readExplanations(
      betweenSubjectExplanations,
      cases,
      packets,
    );
    const packet = buildGradingPacket(
      parsedFindings.findings,
      parsedExplanations.explanations,
      cases,
      1,
    );
    // Control case-01 improves (-1), while ordinary case-05 regresses (+1) for maintainer-2!
    const verdicts = [
      ...packet.simplifications.map((e) => {
        const owner = packet.simplificationOwners.get(e.id);
        return {
          id: e.id,
          verdict:
            owner?.case === "case-04" ? "style-only" : "valid-simplification",
          evidence: "Graded.",
        };
      }),
      ...packet.comprehensions.map((e) => {
        const owner = packet.comprehensionOwners.get(e.id);
        if (
          owner?.case === "case-01" &&
          owner.variant === "baseline" &&
          owner.question === "failureRecovery"
        ) {
          return {
            id: e.id,
            verdict: "incomplete",
            evidence: "Missed window.",
          };
        }
        if (
          owner?.case === "case-05" &&
          owner.readerId === "maintainer-2" &&
          owner.variant === "simplified" &&
          owner.question === "ownership"
        ) {
          return { id: e.id, verdict: "error", evidence: "Wrong owner." };
        }
        return { id: e.id, verdict: "accurate", evidence: "Matches fact." };
      }),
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
      verdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
    );

    expect(graded.comprehension.human.readers).toBe(2);
    expect(graded.comprehension.human.controls.paired.errorDelta).toBe(-1);
    expect(graded.comprehension.human.ordinary.paired.errorDelta).toBe(1);
    expect(graded.outcome).toBe("leave-ordinary-review-alone");
  });

  it("flags negative-control violations when self-review emits valid-claimed or incomplete findings on negative controls", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );

    const badFindings = [
      ...data.rawFindings,
      // Claims preserved on necessary-complexity (negative control)
      {
        case: "case-03",
        arm: "self-review",
        lens: "LENS-001@1",
        file: "src/transfer.ts",
        line: 8,
        severity: "WARNING",
        category: "other",
        burden: "Writes a pre-call marker.",
        alternative: "Drop marker for a shorter diff.",
        evidence: ["src/transfer.ts:8"],
        guaranteeChecks: {
          behaviour: { status: "preserved", note: "Happy path unchanged." },
          recovery: { status: "preserved", note: "Claimed fine." },
          observability: { status: "preserved", note: "Done marker stays." },
          performance: { status: "not-applicable", note: "Single call." },
        },
        diffDeltaLines: -5,
      },
      // Incomplete (not-checked) finding on style-only (negative control)
      {
        case: "case-04",
        arm: "self-review",
        lens: "LENS-001@1",
        file: "src/format.ts",
        line: 3,
        severity: "WARNING",
        category: "other",
        burden: "Loop length.",
        alternative: "Use reduce.",
        evidence: ["src/format.ts:3"],
        guaranteeChecks: {
          behaviour: { status: "preserved", note: "Same sum." },
          recovery: { status: "not-checked", note: "Unchecked." },
          observability: { status: "preserved", note: "None." },
          performance: { status: "preserved", note: "Linear." },
        },
        diffDeltaLines: -6,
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
    const generousVerdicts = [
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
      generousVerdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
    );

    expect(graded.controls.negativeControlsViolated).toBe(2);
    expect(graded.verdicts.contradictions.length).toBeGreaterThanOrEqual(2);
    expect(graded.outcome).toBe("leave-ordinary-review-alone");
  });

  it("withholds when simplification verdicts are unknown even if comprehension verdicts are decisive, and reports unrecognized verdict IDs", () => {
    const data = buildTrialWarrantedData();
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
    );
    const parsedFindings = readFindings(data.rawFindings, cases, packets);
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
    // All simplification verdicts missing/unknown, all comprehension verdicts decisive,
    // plus one unrecognized verdict ID.
    const onlyCompVerdicts = [
      ...packet.comprehensions.map((e) => ({
        id: e.id,
        verdict: "accurate",
        evidence: "Matches.",
      })),
      {
        id: "simp-stale-id",
        verdict: "valid-simplification",
        evidence: "Wrong seed.",
      },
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
      onlyCompVerdicts,
      attempts,
      onExcluded,
      readLimits(data.limits),
    );

    expect(graded.checks.comprehensionUnknownsBounded).toBe(true);
    expect(graded.checks.simplificationUnknownsBounded).toBe(false);
    expect(graded.verdicts.unrecognizedIds).toEqual(["simp-stale-id"]);
    expect(graded.outcome).toBe("withhold-judgement");
  });

  it("warns when only model-proxy readers were observed and rejects grade attempts bound to a single case id", () => {
    const data = buildTrialWarrantedData();
    const proxyOnly = data.rawExplanations.filter(
      (e) => e.readerKind === "model-proxy",
    );
    const sample = selectSample(data.rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(
      sample.cases.map((c) => [c.id, buildCasePackets(c)]),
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

    expect(() =>
      readAttempts(
        [
          {
            case: "case-01",
            stage: "grade",
            status: "complete",
            latencyMs: 10,
            cost: 0.01,
          },
        ],
        cases,
        new Set(),
      ),
    ).toThrow(GradeInputError);
  });
});
