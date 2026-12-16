import { describe, expect, test } from "bun:test";
import { evaluateDecision } from "./decision.ts";
import { type EvidenceDataset, SCHEMA_VERSION } from "./evidence.ts";
import { computeSampleMetrics } from "./metrics.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import { replayAdvisoryAlternative } from "./replay.ts";
import { traceDataset } from "./trace.ts";

function buildReplayDataset(
  includeSevereProofGapLoss: boolean,
): EvidenceDataset {
  const changes = [1, 2, 3, 4].map((n) => ({
    id: `PR-70${n}`,
    sample: "ordinary" as const,
    revisions: [
      { id: "r1", round: 1, at: "2026-12-01T10:00:00Z" },
      { id: "r2", round: 2, at: "2026-12-01T11:00:00Z" },
    ],
    reviewerRuns: [
      {
        id: `rr-${n}-1`,
        reviewer: "rev-a",
        revision: "r1",
        round: 1,
        at: "2026-12-01T10:02:00Z",
        spendUsd: 0.4,
        spendEstimated: false,
        elapsedWaitMs: 10_000,
      },
    ],
    findings: [
      {
        id: `f-${n}-confirmed`,
        reviewer: "rev-a",
        revision: "r1",
        round: 1,
        at: "2026-12-01T10:03:00Z",
        cause: `real-defect-${n}`,
        anchor: { path: "src/core.ts", line: 10 + n },
        severity: "high" as const,
        presentation: "actionable-patch" as const,
        proposedPatch: true,
        proofGap: includeSevereProofGapLoss && n === 1,
        claim: "Real high-severity defect",
        evidence:
          includeSevereProofGapLoss && n === 1
            ? [
                {
                  id: `ev-${n}-gap`,
                  kind: "assertion-only" as const,
                  summary: "hunch without trace",
                  hasProofGap: true,
                },
              ]
            : [
                {
                  id: `ev-${n}-ok`,
                  kind: "failing-test" as const,
                  summary: "verified failing case",
                  hasProofGap: false,
                },
              ],
      },
      {
        id: `f-${n}-false`,
        reviewer: "rev-a",
        revision: "r1",
        round: 1,
        at: "2026-12-01T10:04:00Z",
        cause: `proof-gap-false-alarm-${n}`,
        anchor: { path: "src/core.ts", line: 50 + n },
        severity: "medium" as const,
        presentation: "actionable-patch" as const,
        proposedPatch: true,
        proofGap: true,
        claim: "Unproven patch suggestion",
        evidence: [
          {
            id: `ev-${n}-fa`,
            kind: "assertion-only" as const,
            summary: "no evidence",
            hasProofGap: true,
          },
        ],
      },
    ],
    events: [
      {
        id: `e-${n}-fix-real`,
        kind: "fix" as const,
        revision: "r2",
        round: 2,
        at: "2026-12-01T10:30:00Z",
        findingIds: [`f-${n}-confirmed`],
        commit: `c-real-${n}`,
        unnecessaryChange: false,
        respondingAgentSpendUsd: 1.0,
        spendEstimated: false,
        humanEffortMinutes: 5,
        elapsedWaitMs: 20_000,
      },
      {
        id: `e-${n}-disp-real`,
        kind: "disposition" as const,
        revision: "r2",
        round: 2,
        at: "2026-12-01T10:35:00Z",
        findingIds: [`f-${n}-confirmed`],
        disposition: "addressed" as const,
        unnecessaryChange: false,
        respondingAgentSpendUsd: 0.1,
        spendEstimated: false,
        humanEffortMinutes: 1,
        elapsedWaitMs: 5_000,
      },
      {
        id: `e-${n}-fix-false`,
        kind: "fix" as const,
        revision: "r2",
        round: 2,
        at: "2026-12-01T10:40:00Z",
        findingIds: [`f-${n}-false`],
        commit: `c-false-${n}`,
        unnecessaryChange: true,
        respondingAgentSpendUsd: 1.5,
        spendEstimated: false,
        humanEffortMinutes: 10,
        elapsedWaitMs: 30_000,
      },
      {
        id: `e-${n}-disp-false`,
        kind: "disposition" as const,
        revision: "r2",
        round: 2,
        at: "2026-12-01T10:45:00Z",
        findingIds: [`f-${n}-false`],
        disposition: "addressed" as const,
        unnecessaryChange: true,
        respondingAgentSpendUsd: 0.1,
        spendEstimated: false,
        humanEffortMinutes: 2,
        elapsedWaitMs: 5_000,
      },
    ],
  }));

  const verdicts = [1, 2, 3, 4].flatMap((n) => [
    {
      changeId: `PR-70${n}`,
      cause: `real-defect-${n}`,
      diagnosisVerdict: "confirmed" as const,
      patchVerdict: "valid" as const,
      evidence: "Confirmed by independent test",
      grader: "g1",
    },
    {
      changeId: `PR-70${n}`,
      cause: `proof-gap-false-alarm-${n}`,
      diagnosisVerdict: "refuted" as const,
      patchVerdict: "unnecessary" as const,
      evidence: "Unnecessary rewrite refuted",
      grader: "g1",
    },
  ]);

  return {
    schemaVersion: SCHEMA_VERSION,
    datasetName: includeSevereProofGapLoss ? "severe-loss" : "savings-clean",
    changes,
    verdicts,
    missingEvents: [],
  };
}

describe("replayAdvisoryAlternative and evaluateDecision (AC-4)", () => {
  test("demotes proof-gap actionable patches to questions, keeps observed and simulated separate, and supports a wider trial when criteria pass", () => {
    const traced = traceDataset(buildReplayDataset(false));
    const metrics = computeSampleMetrics(
      traced.changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    const replay = replayAdvisoryAlternative(
      traced.changes,
      metrics,
      DEFAULT_PROTOCOL,
    );

    expect(replay.simulatedEffects.isSimulated).toBe(true);
    expect(replay.observedSummary.proofGapActionablePatches).toBe(4);
    expect(replay.simulatedEffects.demotedToQuestionCount).toBe(4);
    expect(replay.simulatedEffects.keptActionablePatchCount).toBe(4);
    expect(replay.simulatedEffects.falseAlarmPatchesPrevented).toBe(4);
    expect(replay.simulatedEffects.validFindingsLost).toBe(0);
    expect(replay.simulatedEffects.severeValidFindingsLost).toBe(0);
    // Avoidable unnecessary fix spend: 4 * 1.5 = 6.0 (out of 4 * 2.7 = 10.8 total responding spend -> ~55.6%)
    expect(
      replay.simulatedEffects.avoidableRespondingAgentSpendUsd.low,
    ).toBeCloseTo(6.0, 6);
    expect(replay.simulatedEffects.avoidableHumanEffortMinutes.low).toBeCloseTo(
      40,
      6,
    );

    const emptyControlMetrics = computeSampleMetrics(
      [],
      DEFAULT_PROTOCOL,
      "controls",
    );
    const emptyControlReplay = replayAdvisoryAlternative(
      [],
      emptyControlMetrics,
      DEFAULT_PROTOCOL,
    );
    const decision = evaluateDecision(
      metrics,
      replay,
      [],
      emptyControlReplay,
      DEFAULT_PROTOCOL,
    );
    expect(decision.outcome).toBe("justify-wider-trial");
    expect(decision.widerTrialConditions.length).toBeGreaterThan(0);
  });

  test("returns leave-unchanged when requiring evidence would lose a verified severe finding", () => {
    const traced = traceDataset(buildReplayDataset(true));
    const metrics = computeSampleMetrics(
      traced.changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    const replay = replayAdvisoryAlternative(
      traced.changes,
      metrics,
      DEFAULT_PROTOCOL,
    );

    expect(replay.simulatedEffects.validFindingsLost).toBe(1);
    expect(replay.simulatedEffects.severeValidFindingsLost).toBe(1);

    const emptyControlMetrics = computeSampleMetrics(
      [],
      DEFAULT_PROTOCOL,
      "controls",
    );
    const emptyControlReplay = replayAdvisoryAlternative(
      [],
      emptyControlMetrics,
      DEFAULT_PROTOCOL,
    );
    const decision = evaluateDecision(
      metrics,
      replay,
      [],
      emptyControlReplay,
      DEFAULT_PROTOCOL,
    );
    expect(decision.outcome).toBe("leave-unchanged");
  });
});
