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
    expect(decision.outcome).toBe("withhold");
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
    expect(decision.outcome).toBe("withhold");
  });

  test("withholds when joint grading-and-spend coverage falls below minCoverage even if each margin passes", () => {
    const base = buildReplayDataset(false);
    // Add a 5th change that is ungraded, and drop reviewer spend on Change 2:
    // graded = 4/5 (80%), completeSpend = 4/5 (80%), but intersection = 3/5 (60% < 80%)!
    const extraChange = structuredClone(base.changes[0]);
    const changeTwo = base.changes[1];
    if (extraChange === undefined || changeTwo === undefined) {
      throw new Error("missing base change");
    }
    const [r0] = extraChange.reviewerRuns;
    const [f0, f1] = extraChange.findings;
    const [e0, e1, e2, e3] = extraChange.events;
    const [c2r0] = changeTwo.reviewerRuns;
    if (
      r0 === undefined ||
      f0 === undefined ||
      f1 === undefined ||
      e0 === undefined ||
      e1 === undefined ||
      e2 === undefined ||
      e3 === undefined ||
      c2r0 === undefined
    ) {
      throw new Error("missing cloned change entries");
    }
    extraChange.id = "PR-705";
    r0.id = "rr-5-1";
    f0.id = "f-5-confirmed";
    f0.cause = "real-defect-5";
    f1.id = "f-5-false";
    f1.cause = "proof-gap-false-alarm-5";
    e0.id = "e-5-fix-real";
    e0.findingIds = ["f-5-confirmed"];
    e1.id = "e-5-disp-real";
    e1.findingIds = ["f-5-confirmed"];
    e2.id = "e-5-fix-false";
    e2.findingIds = ["f-5-false"];
    e3.id = "e-5-disp-false";
    e3.findingIds = ["f-5-false"];
    base.changes.push(extraChange);
    // Drop reviewer spend on Change 2 while leaving its verdicts intact.
    c2r0.spendUsd = null;

    // On graded, refuted PR-701::proof-gap-false-alarm-1, make its fix missing human effort and add a
    // second exclusive avoidable event with measured effort (5 min) to verify null latches and never coerces to 0.
    const pr1FalseFix = base.changes[0]?.events.find(
      (e) => e.id === "e-1-fix-false",
    );
    if (pr1FalseFix === undefined) throw new Error("missing PR-701 false fix");
    pr1FalseFix.humanEffortMinutes = null;
    base.changes[0]?.events.push({
      id: "e-1-revert-false",
      kind: "revert-or-undo",
      revision: "r2",
      round: 2,
      at: "2026-12-01T10:50:00Z",
      findingIds: ["f-1-false"],
      commit: "rev-1-false",
      unnecessaryChange: true,
      respondingAgentSpendUsd: 0.4,
      spendEstimated: false,
      humanEffortMinutes: 5,
      elapsedWaitMs: 10_000,
    });

    const traced = traceDataset(base);
    const metrics = computeSampleMetrics(
      traced.changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    expect(metrics.gradedChangeCount).toBe(4);
    expect(metrics.completeSpendChangeCount).toBe(0);
    expect(metrics.completeCoverageChangeCount).toBe(0);

    const replay = replayAdvisoryAlternative(
      traced.changes,
      metrics,
      DEFAULT_PROTOCOL,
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
    expect(decision.outcome).toBe("withhold");

    const pr1False = replay.findings.find(
      (f) => f.changeId === "PR-701" && f.cause === "proof-gap-false-alarm-1",
    );
    expect(pr1False?.classification).toBe("false-alarm-patch-prevented");
    expect(pr1False?.directAvoidableAgentSpendUsd).toBeCloseTo(1.9, 6);
    expect(pr1False?.directAvoidableHumanMinutes).toBeNull();
  });
});

describe("extra-round scoping and positive control losses", () => {
  test("counts extra rounds on the same revision and round separately across changes", () => {
    const dataset = buildReplayDataset(false);
    for (const change of dataset.changes) {
      change.events.push({
        id: `${change.id}-extra-false`,
        kind: "extra-round",
        revision: "r2",
        round: 2,
        at: "2026-12-01T10:50:00Z",
        findingIds: [`${change.id.replace("PR-70", "f-")}-false`],
        unnecessaryChange: true,
        respondingAgentSpendUsd: 0.3,
        spendEstimated: false,
        humanEffortMinutes: 3,
        elapsedWaitMs: 10_000,
      });
    }
    const traced = traceDataset(dataset);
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
    expect(replay.simulatedEffects.avoidableExtraRounds.low).toBe(4);
    expect(replay.simulatedEffects.avoidableExtraRounds.high).toBe(4);
  });

  test("keeps the round key unambiguous when ids and revisions contain delimiters", () => {
    const change = (
      id: string,
      revision: string,
      cause: string,
    ): EvidenceDataset["changes"][number] => ({
      id,
      sample: "ordinary",
      revisions: [{ id: revision, round: 2, at: "2026-12-01T10:00:00Z" }],
      reviewerRuns: [],
      findings: [
        {
          id: `${id}-finding`,
          reviewer: "rev-a",
          revision,
          round: 1,
          at: "2026-12-01T10:01:00Z",
          cause,
          anchor: { path: "src/a.ts", line: 1 },
          severity: "medium",
          presentation: "actionable-patch",
          proposedPatch: true,
          proofGap: true,
          claim: "Unproven patch suggestion",
          evidence: [
            {
              id: `${id}-evidence`,
              kind: "assertion-only",
              summary: "no evidence",
              hasProofGap: true,
            },
          ],
        },
      ],
      events: [
        {
          id: `${id}-extra`,
          kind: "extra-round",
          revision,
          round: 2,
          at: "2026-12-01T10:30:00Z",
          findingIds: [`${id}-finding`],
          unnecessaryChange: true,
          respondingAgentSpendUsd: 0.3,
          spendEstimated: false,
          humanEffortMinutes: 3,
          elapsedWaitMs: 10_000,
        },
      ],
    });
    const dataset: EvidenceDataset = {
      schemaVersion: SCHEMA_VERSION,
      datasetName: "ambiguous-round-key",
      changes: [
        change("a:b", "c", "false-alarm-a-b"),
        change("a", "b:c", "false-alarm-a"),
      ],
      verdicts: [
        {
          changeId: "a:b",
          cause: "false-alarm-a-b",
          diagnosisVerdict: "refuted",
          patchVerdict: "unnecessary",
          evidence: "Refuted by independent test",
          grader: "g1",
        },
        {
          changeId: "a",
          cause: "false-alarm-a",
          diagnosisVerdict: "refuted",
          patchVerdict: "unnecessary",
          evidence: "Refuted by independent test",
          grader: "g1",
        },
      ],
      missingEvents: [],
    };
    const traced = traceDataset(dataset);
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
    expect(replay.simulatedEffects.avoidableExtraRounds.low).toBe(2);
    expect(replay.simulatedEffects.avoidableExtraRounds.high).toBe(2);
  });

  test("counts a round's lower bound when a later event is exclusive", () => {
    const dataset: EvidenceDataset = {
      schemaVersion: SCHEMA_VERSION,
      datasetName: "shared-then-exclusive-extra-round",
      changes: [
        {
          id: "PR-703",
          sample: "ordinary",
          revisions: [
            { id: "r1", round: 1, at: "2026-12-01T10:00:00Z" },
            { id: "r2", round: 2, at: "2026-12-01T10:20:00Z" },
          ],
          reviewerRuns: [],
          findings: [
            {
              id: "f-false",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:01:00Z",
              cause: "false-alarm",
              anchor: { path: "src/a.ts", line: 1 },
              severity: "medium",
              presentation: "actionable-patch",
              proposedPatch: true,
              proofGap: true,
              claim: "Unproven patch suggestion",
              evidence: [
                {
                  id: "e-false",
                  kind: "assertion-only",
                  summary: "no evidence",
                  hasProofGap: true,
                },
              ],
            },
            {
              id: "f-keep",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:02:00Z",
              cause: "kept-defect",
              anchor: { path: "src/b.ts", line: 2 },
              severity: "high",
              presentation: "actionable-patch",
              proposedPatch: true,
              proofGap: false,
              claim: "Verified defect",
              evidence: [
                {
                  id: "e-keep",
                  kind: "failing-test",
                  summary: "repro",
                  hasProofGap: false,
                },
              ],
            },
          ],
          events: [
            {
              id: "ev-shared",
              kind: "extra-round",
              revision: "r2",
              round: 2,
              at: "2026-12-01T10:30:00Z",
              findingIds: ["f-false", "f-keep"],
              unnecessaryChange: true,
              respondingAgentSpendUsd: 0.5,
              spendEstimated: false,
              humanEffortMinutes: 3,
              elapsedWaitMs: 10_000,
            },
            {
              id: "ev-exclusive",
              kind: "extra-round",
              revision: "r2",
              round: 2,
              at: "2026-12-01T10:40:00Z",
              findingIds: ["f-false"],
              unnecessaryChange: true,
              respondingAgentSpendUsd: 0.2,
              spendEstimated: false,
              humanEffortMinutes: 1,
              elapsedWaitMs: 5_000,
            },
          ],
        },
      ],
      verdicts: [
        {
          changeId: "PR-703",
          cause: "false-alarm",
          diagnosisVerdict: "refuted",
          patchVerdict: "unnecessary",
          evidence: "Refuted by independent test",
          grader: "g1",
        },
        {
          changeId: "PR-703",
          cause: "kept-defect",
          diagnosisVerdict: "confirmed",
          patchVerdict: "valid",
          evidence: "Confirmed by independent test",
          grader: "g1",
        },
      ],
      missingEvents: [],
    };
    const traced = traceDataset(dataset);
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
    expect(replay.simulatedEffects.avoidableExtraRounds.low).toBe(1);
    expect(replay.simulatedEffects.avoidableExtraRounds.high).toBe(1);
  });

  test("counts a confirmed finding with a harmful patch as lost in the positive control", () => {
    const controlChange = {
      id: "CTRL-POS-HARMFUL",
      sample: "control-positive" as const,
      controlLabel: "confirmed defect with harmful patch",
      revisions: [{ id: "r1", round: 1, at: "2026-12-01T10:00:00Z" }],
      reviewerRuns: [
        {
          id: "rr-pos",
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: "2026-12-01T10:01:00Z",
          spendUsd: 0.5,
          spendEstimated: false,
          elapsedWaitMs: 10_000,
        },
      ],
      findings: [
        {
          id: "f-pos",
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: "2026-12-01T10:02:00Z",
          cause: "severe-defect-harmful-patch",
          anchor: { path: "src/a.ts", line: 1 },
          severity: "critical" as const,
          presentation: "actionable-patch" as const,
          proposedPatch: true,
          proofGap: true,
          claim: "Severe defect with a harmful patch",
          evidence: [
            {
              id: "e1",
              kind: "assertion-only" as const,
              summary: "patch suggested without proof",
              hasProofGap: true,
            },
          ],
        },
        {
          id: "f-keep",
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: "2026-12-01T10:03:00Z",
          cause: "severe-defect-kept",
          anchor: { path: "src/b.ts", line: 2 },
          severity: "high" as const,
          presentation: "actionable-patch" as const,
          proposedPatch: true,
          proofGap: false,
          claim: "Severe defect with a well-evidenced patch",
          evidence: [
            {
              id: "e2",
              kind: "failing-test" as const,
              summary: "independent failing test",
              hasProofGap: false,
            },
          ],
        },
      ],
      events: [
        {
          id: "ev-ver",
          kind: "verification" as const,
          revision: "r1",
          round: 1,
          at: "2026-12-01T10:05:00Z",
          findingIds: ["f-pos"],
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.1,
          spendEstimated: false,
          humanEffortMinutes: 1,
          elapsedWaitMs: 1_000,
        },
        {
          id: "ev-fix",
          kind: "fix" as const,
          revision: "r1",
          round: 1,
          at: "2026-12-01T10:10:00Z",
          findingIds: ["f-pos"],
          commit: "bad1",
          unnecessaryChange: true,
          respondingAgentSpendUsd: 1.0,
          spendEstimated: false,
          humanEffortMinutes: 5,
          elapsedWaitMs: 5_000,
        },
        {
          id: "ev-disp",
          kind: "disposition" as const,
          revision: "r1",
          round: 1,
          at: "2026-12-01T10:12:00Z",
          findingIds: ["f-pos"],
          disposition: "addressed" as const,
          unnecessaryChange: true,
          respondingAgentSpendUsd: 0,
          spendEstimated: false,
          humanEffortMinutes: 0,
          elapsedWaitMs: 0,
        },
      ],
    };
    const dataset: EvidenceDataset = {
      schemaVersion: SCHEMA_VERSION,
      datasetName: "positive-control-harmful-patch",
      changes: [controlChange],
      verdicts: [
        {
          changeId: "CTRL-POS-HARMFUL",
          cause: "severe-defect-harmful-patch",
          diagnosisVerdict: "confirmed",
          patchVerdict: "harmful",
          evidence: "Independent test confirmed the defect and harmful patch",
          grader: "g1",
        },
        {
          changeId: "CTRL-POS-HARMFUL",
          cause: "severe-defect-kept",
          diagnosisVerdict: "confirmed",
          patchVerdict: "valid",
          evidence: "Independent test confirmed the defect and valid patch",
          grader: "g1",
        },
      ],
      missingEvents: [],
    };
    const traced = traceDataset(dataset);
    const controlMetrics = computeSampleMetrics(
      traced.changes,
      DEFAULT_PROTOCOL,
      "controls",
    );
    const controlReplay = replayAdvisoryAlternative(
      traced.changes,
      controlMetrics,
      DEFAULT_PROTOCOL,
    );
    const harmful = controlReplay.findings.find(
      (finding) => finding.cause === "severe-defect-harmful-patch",
    );
    expect(harmful?.classification).toBe("confirmed-harmful-patch-avoided");
    const emptyMetrics = computeSampleMetrics([], DEFAULT_PROTOCOL, "ordinary");
    const emptyReplay = replayAdvisoryAlternative(
      [],
      emptyMetrics,
      DEFAULT_PROTOCOL,
    );
    const decision = evaluateDecision(
      emptyMetrics,
      emptyReplay,
      traced.changes,
      controlReplay,
      DEFAULT_PROTOCOL,
    );
    expect(decision.controls[0]?.passed).toBe(false);
    expect(decision.controls[0]?.detail).toContain("kept=1");
    expect(decision.controls[0]?.detail).toContain("lost=1");
  });
});

describe("missing lifecycle events in simulated spend share", () => {
  test("withholds the avoidable spend share while recorded lifecycle events are missing", () => {
    const dataset = buildReplayDataset(false);
    const before = traceDataset(dataset);
    const beforeMetrics = computeSampleMetrics(
      before.changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    const beforeReplay = replayAdvisoryAlternative(
      before.changes,
      beforeMetrics,
      DEFAULT_PROTOCOL,
    );
    expect(
      beforeReplay.simulatedEffects.avoidableSpendShareOfResponding.low,
    ).toBeNull();
    expect(
      beforeReplay.simulatedEffects.avoidableSpendShareOfResponding.high,
    ).toBeNull();

    for (const change of dataset.changes) {
      for (const finding of change.findings) {
        change.events.push({
          id: `${finding.id}-ver`,
          kind: "verification",
          revision: finding.revision,
          round: finding.round,
          at: finding.at,
          findingIds: [finding.id],
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0,
          spendEstimated: false,
          humanEffortMinutes: 0,
          elapsedWaitMs: 0,
        });
      }
    }
    const after = traceDataset(dataset);
    const afterMetrics = computeSampleMetrics(
      after.changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    const afterReplay = replayAdvisoryAlternative(
      after.changes,
      afterMetrics,
      DEFAULT_PROTOCOL,
    );
    expect(
      afterReplay.simulatedEffects.avoidableSpendShareOfResponding.low,
    ).toBeCloseTo(6.0 / 10.8, 6);
  });
});
