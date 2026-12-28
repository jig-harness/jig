import { describe, expect, test } from "bun:test";
import { type EvidenceDataset, SCHEMA_VERSION } from "./evidence.ts";
import { computeSampleMetrics } from "./metrics.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import { traceDataset } from "./trace.ts";

describe("computeSampleMetrics (AC-3)", () => {
  test("handles zero-confirmation case without Infinity or NaN and keeps disputed claims separate", () => {
    const dataset: EvidenceDataset = {
      schemaVersion: SCHEMA_VERSION,
      datasetName: "zero-confirmations",
      changes: [
        {
          id: "PR-601",
          sample: "ordinary",
          revisions: [{ id: "r1", round: 1, at: "2026-12-01T10:00:00Z" }],
          reviewerRuns: [
            {
              id: "rr-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:01:00Z",
              spendUsd: 0.6,
              spendEstimated: false,
              elapsedWaitMs: 10_000,
            },
          ],
          findings: [
            {
              id: "f-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:02:00Z",
              cause: "false-alarm-1",
              anchor: { path: "src/x.ts", line: 5 },
              severity: "high",
              presentation: "actionable-patch",
              proposedPatch: true,
              proofGap: true,
              claim: "False alarm",
              evidence: [
                {
                  id: "e1",
                  kind: "assertion-only",
                  summary: "guess",
                  hasProofGap: true,
                },
              ],
            },
            {
              id: "f-2",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:03:00Z",
              cause: "disputed-1",
              anchor: { path: "src/y.ts", line: 9 },
              severity: "critical",
              presentation: "comment",
              proposedPatch: false,
              proofGap: true,
              claim: "Disputed edge case",
              evidence: [
                {
                  id: "e2",
                  kind: "assertion-only",
                  summary: "disputed",
                  hasProofGap: true,
                },
              ],
            },
          ],
          events: [
            {
              id: "ev-1",
              kind: "verification",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:10:00Z",
              findingIds: ["f-1"],
              unnecessaryChange: false,
              respondingAgentSpendUsd: 1.2,
              spendEstimated: false,
              humanEffortMinutes: 10,
              elapsedWaitMs: 20_000,
            },
            {
              id: "ev-1b",
              kind: "disposition",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:12:00Z",
              findingIds: ["f-1"],
              disposition: "unresolved",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-2-ver",
              kind: "verification",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:14:00Z",
              findingIds: ["f-2"],
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-2",
              kind: "disposition",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:15:00Z",
              findingIds: ["f-2"],
              disposition: "deferred",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0.8,
              spendEstimated: false,
              humanEffortMinutes: 5,
              elapsedWaitMs: 15_000,
            },
          ],
        },
      ],
      verdicts: [
        {
          changeId: "PR-601",
          cause: "false-alarm-1",
          diagnosisVerdict: "refuted",
          patchVerdict: "unnecessary",
          evidence: "Not reproducible",
          grader: "g1",
        },
        {
          changeId: "PR-601",
          cause: "disputed-1",
          diagnosisVerdict: "disputed",
          patchVerdict: "unknown",
          evidence: "Open disagreement",
          grader: "g1",
        },
      ],
      missingEvents: [],
    };

    const metrics = computeSampleMetrics(
      traceDataset(dataset).changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );

    expect(metrics.confirmedFindings).toBe(0);
    expect(metrics.verifiedSevereFindings).toBe(0);
    expect(metrics.falseAlarms).toBe(1);
    expect(metrics.disputedClaims).toBe(1);
    expect(metrics.unresolvedClaimsTotal).toBe(2); // f-1 lacks disposition + f-2 is disputed
    expect(metrics.overallCostPerConfirmed.reviewerSpendUsd.status).toBe(
      "zero-confirmations",
    );
    expect(
      metrics.overallCostPerConfirmed.reviewerSpendUsd.costPerConfirmed,
    ).toBeNull();
    expect(
      metrics.overallCostPerConfirmed.respondingAgentSpendUsd.observedTotal,
    ).toBeCloseTo(2.0, 6);
    expect(
      metrics.overallCostPerConfirmed.respondingAgentSpendUsd.denominator,
    ).toBe(0);
    expect(metrics.bySeverity).toHaveLength(4);
    const highRow = metrics.bySeverity.find((r) => r.severity === "high");
    expect(highRow?.respondingAgentSpend.status).toBe("zero-confirmations");
    expect(highRow?.respondingAgentSpend.costPerConfirmed).toBeNull();
  });

  test("computes per-severity cost per confirmed finding with exact denominators and withholds when incomplete", () => {
    const dataset: EvidenceDataset = {
      schemaVersion: SCHEMA_VERSION,
      datasetName: "severity-denominators",
      changes: [
        {
          id: "PR-602",
          sample: "ordinary",
          revisions: [{ id: "r1", round: 1, at: "2026-12-01T10:00:00Z" }],
          reviewerRuns: [
            {
              id: "rr-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:01:00Z",
              spendUsd: 1.0,
              spendEstimated: false,
              elapsedWaitMs: 10_000,
            },
          ],
          findings: [
            {
              id: "f-high-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:02:00Z",
              cause: "high-confirmed",
              anchor: { path: "src/a.ts", line: 1 },
              severity: "high",
              presentation: "actionable-patch",
              proposedPatch: true,
              proofGap: false,
              claim: "Real high bug",
              evidence: [
                {
                  id: "e1",
                  kind: "failing-test",
                  summary: "repro",
                  hasProofGap: false,
                },
              ],
            },
            {
              id: "f-high-2",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:03:00Z",
              cause: "high-refuted",
              anchor: { path: "src/a.ts", line: 20 },
              severity: "high",
              presentation: "actionable-patch",
              proposedPatch: true,
              proofGap: true,
              claim: "False high alarm",
              evidence: [
                {
                  id: "e2",
                  kind: "assertion-only",
                  summary: "no proof",
                  hasProofGap: true,
                },
              ],
            },
            {
              id: "f-med-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:04:00Z",
              cause: "med-confirmed",
              anchor: { path: "src/b.ts", line: 10 },
              severity: "medium",
              presentation: "comment",
              proposedPatch: false,
              proofGap: false,
              claim: "Medium issue",
              evidence: [
                {
                  id: "e3",
                  kind: "code-trace",
                  summary: "trace",
                  hasProofGap: false,
                },
              ],
            },
          ],
          events: [
            {
              id: "ev-h1",
              kind: "fix",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:10:00Z",
              findingIds: ["f-high-1"],
              commit: "aaa",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 2.0,
              spendEstimated: false,
              humanEffortMinutes: 10,
              elapsedWaitMs: 10_000,
            },
            {
              id: "ev-h2",
              kind: "verification",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:12:00Z",
              findingIds: ["f-high-2"],
              unnecessaryChange: false,
              respondingAgentSpendUsd: 1.0,
              spendEstimated: false,
              humanEffortMinutes: 5,
              elapsedWaitMs: 10_000,
            },
            {
              id: "ev-m1",
              kind: "fix",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:15:00Z",
              findingIds: ["f-med-1"],
              commit: "bbb",
              unnecessaryChange: false,
              respondingAgentSpendUsd: null,
              spendEstimated: false,
              humanEffortMinutes: 4,
              elapsedWaitMs: 10_000,
            },
            {
              id: "ev-h1-ver",
              kind: "verification",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:09:00Z",
              findingIds: ["f-high-1"],
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-h1-disp",
              kind: "disposition",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:11:00Z",
              findingIds: ["f-high-1"],
              disposition: "addressed",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-h2-disp",
              kind: "disposition",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:13:00Z",
              findingIds: ["f-high-2"],
              disposition: "rejected",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-m1-ver",
              kind: "verification",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:14:00Z",
              findingIds: ["f-med-1"],
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-m1-disp",
              kind: "disposition",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:16:00Z",
              findingIds: ["f-med-1"],
              disposition: "addressed",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
          ],
        },
      ],
      verdicts: [
        {
          changeId: "PR-602",
          cause: "high-confirmed",
          diagnosisVerdict: "confirmed",
          patchVerdict: "valid",
          evidence: "Verified",
          grader: "g1",
        },
        {
          changeId: "PR-602",
          cause: "high-refuted",
          diagnosisVerdict: "refuted",
          patchVerdict: "unnecessary",
          evidence: "Refuted",
          grader: "g1",
        },
        {
          changeId: "PR-602",
          cause: "med-confirmed",
          diagnosisVerdict: "confirmed",
          patchVerdict: "valid",
          evidence: "Verified",
          grader: "g1",
        },
      ],
      missingEvents: [],
    };

    const metrics = computeSampleMetrics(
      traceDataset(dataset).changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );

    expect(metrics.confirmedFindings).toBe(2);
    expect(metrics.verifiedSevereFindings).toBe(1);
    expect(
      metrics.overallCostPerConfirmed.reviewerSpendUsd.costPerConfirmed,
    ).toBeCloseTo(0.5, 6);
    // Overall responding spend has 1 missing measurement (ev-m1), so per-confirmed is withheld!
    expect(metrics.overallCostPerConfirmed.respondingAgentSpendUsd.status).toBe(
      "incomplete-measurements",
    );
    expect(
      metrics.overallCostPerConfirmed.respondingAgentSpendUsd.costPerConfirmed,
    ).toBeNull();

    // High severity has complete measurements: (2.0 + 1.0) / 1 confirmed = 3.0!
    const highRow = metrics.bySeverity.find((r) => r.severity === "high");
    expect(highRow?.respondingAgentSpend.status).toBe("defined");
    expect(highRow?.respondingAgentSpend.denominator).toBe(1);
    expect(highRow?.respondingAgentSpend.costPerConfirmed).toBeCloseTo(3.0, 6);
    expect(highRow?.observedHumanEffort.costPerConfirmed).toBeCloseTo(15, 6);

    // Medium severity has missing respondingAgentSpend -> withheld, while humanEffort is complete (4 / 1 = 4)!
    const medRow = metrics.bySeverity.find((r) => r.severity === "medium");
    expect(medRow?.respondingAgentSpend.status).toBe("incomplete-measurements");
    expect(medRow?.observedHumanEffort.status).toBe("defined");
    expect(medRow?.observedHumanEffort.costPerConfirmed).toBeCloseTo(4, 6);

    // Cross-severity shared event with null humanEffortMinutes must withhold humanEffort per-confirmed on both severities!
    dataset.changes[0]?.events.push({
      id: "ev-cross-sev",
      kind: "fix",
      revision: "r1",
      round: 1,
      at: "2026-12-01T10:20:00Z",
      findingIds: ["f-high-1", "f-med-1"],
      commit: "ccc",
      unnecessaryChange: false,
      respondingAgentSpendUsd: 0.5,
      spendEstimated: false,
      humanEffortMinutes: null,
      elapsedWaitMs: 5_000,
    });
    const withSharedNull = computeSampleMetrics(
      traceDataset(dataset).changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    const highAfter = withSharedNull.bySeverity.find(
      (r) => r.severity === "high",
    );
    expect(highAfter?.observedHumanEffort.status).toBe(
      "incomplete-measurements",
    );
    expect(highAfter?.observedHumanEffort.sharedMissingCount).toBe(1);
    expect(highAfter?.observedHumanEffort.sharedExcludedEventCount).toBe(1);
  });
});

describe("missing lifecycle events in cost-per-confirmed ratios", () => {
  test("withholds cost per confirmed finding when trace reports a missing verification event or reviewer-run note", () => {
    const dataset: EvidenceDataset = {
      schemaVersion: SCHEMA_VERSION,
      datasetName: "missing-lifecycle-events",
      changes: [
        {
          id: "PR-611",
          sample: "ordinary",
          revisions: [{ id: "r1", round: 1, at: "2026-12-01T10:00:00Z" }],
          reviewerRuns: [
            {
              id: "rr-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:01:00Z",
              spendUsd: 1.0,
              spendEstimated: false,
              elapsedWaitMs: 10_000,
            },
          ],
          findings: [
            {
              id: "f-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:02:00Z",
              cause: "missing-verification",
              anchor: { path: "src/a.ts", line: 1 },
              severity: "high",
              presentation: "actionable-patch",
              proposedPatch: true,
              proofGap: false,
              claim: "Real high bug",
              evidence: [
                {
                  id: "e1",
                  kind: "failing-test",
                  summary: "repro",
                  hasProofGap: false,
                },
              ],
            },
          ],
          events: [
            {
              id: "ev-fix",
              kind: "fix",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:10:00Z",
              findingIds: ["f-1"],
              commit: "abc",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 2.0,
              spendEstimated: false,
              humanEffortMinutes: 10,
              elapsedWaitMs: 10_000,
            },
            {
              id: "ev-disp",
              kind: "disposition",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:12:00Z",
              findingIds: ["f-1"],
              disposition: "addressed",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
          ],
        },
      ],
      verdicts: [
        {
          changeId: "PR-611",
          cause: "missing-verification",
          diagnosisVerdict: "confirmed",
          patchVerdict: "valid",
          evidence: "Verified",
          grader: "g1",
        },
      ],
      missingEvents: [],
    };
    const traced = traceDataset(dataset);
    const missingVerification = computeSampleMetrics(
      traced.changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    expect(
      missingVerification.overallCostPerConfirmed.respondingAgentSpendUsd
        .status,
    ).toBe("incomplete-measurements");
    expect(
      missingVerification.overallCostPerConfirmed.respondingAgentSpendUsd
        .costPerConfirmed,
    ).toBeNull();
    expect(
      missingVerification.overallCostPerConfirmed.reviewerSpendUsd.status,
    ).toBe("incomplete-measurements");
    const highRow = missingVerification.bySeverity.find(
      (r) => r.severity === "high",
    );
    expect(highRow?.respondingAgentSpend.status).toBe(
      "incomplete-measurements",
    );
    expect(
      highRow?.respondingAgentSpend.missingEventCount,
    ).toBeGreaterThanOrEqual(1);

    // Supply the verification event, then add an explicit missing reviewer-run note.
    dataset.changes[0]?.events.push({
      id: "ev-ver",
      kind: "verification",
      revision: "r1",
      round: 1,
      at: "2026-12-01T10:05:00Z",
      findingIds: ["f-1"],
      unnecessaryChange: false,
      respondingAgentSpendUsd: 0,
      spendEstimated: false,
      humanEffortMinutes: 0,
      elapsedWaitMs: 0,
    });
    const complete = computeSampleMetrics(
      traceDataset(dataset).changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    expect(
      complete.overallCostPerConfirmed.respondingAgentSpendUsd.status,
    ).toBe("defined");

    dataset.missingEvents.push({
      changeId: "PR-611",
      expectedKind: "reviewer-run",
      reason: "Second reviewer run was not exported",
    });
    const withNote = computeSampleMetrics(
      traceDataset(dataset).changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    expect(
      withNote.overallCostPerConfirmed.respondingAgentSpendUsd.status,
    ).toBe("incomplete-measurements");
    const highAfterNote = withNote.bySeverity.find(
      (r) => r.severity === "high",
    );
    expect(highAfterNote?.respondingAgentSpend.status).toBe(
      "incomplete-measurements",
    );
  });

  test("counts a change-level missing event once per severity group", () => {
    const dataset: EvidenceDataset = {
      schemaVersion: SCHEMA_VERSION,
      datasetName: "shared-change-level-missing-event",
      changes: [
        {
          id: "PR-612",
          sample: "ordinary",
          revisions: [{ id: "r1", round: 1, at: "2026-12-01T10:00:00Z" }],
          reviewerRuns: [
            {
              id: "rr-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:01:00Z",
              spendUsd: 1.0,
              spendEstimated: false,
              elapsedWaitMs: 10_000,
            },
          ],
          findings: [
            {
              id: "f-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:02:00Z",
              cause: "high-defect-1",
              anchor: { path: "src/a.ts", line: 1 },
              severity: "high",
              presentation: "actionable-patch",
              proposedPatch: true,
              proofGap: false,
              claim: "First high bug",
              evidence: [
                {
                  id: "e1",
                  kind: "failing-test",
                  summary: "repro",
                  hasProofGap: false,
                },
              ],
            },
            {
              id: "f-2",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:03:00Z",
              cause: "high-defect-2",
              anchor: { path: "src/b.ts", line: 2 },
              severity: "high",
              presentation: "actionable-patch",
              proposedPatch: true,
              proofGap: false,
              claim: "Second high bug",
              evidence: [
                {
                  id: "e2",
                  kind: "failing-test",
                  summary: "repro",
                  hasProofGap: false,
                },
              ],
            },
          ],
          events: [
            {
              id: "ev-1-ver",
              kind: "verification",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:05:00Z",
              findingIds: ["f-1"],
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-1-disp",
              kind: "disposition",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:06:00Z",
              findingIds: ["f-1"],
              disposition: "rejected",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-2-ver",
              kind: "verification",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:07:00Z",
              findingIds: ["f-2"],
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
            {
              id: "ev-2-disp",
              kind: "disposition",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:08:00Z",
              findingIds: ["f-2"],
              disposition: "rejected",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0,
              spendEstimated: false,
              humanEffortMinutes: 0,
              elapsedWaitMs: 0,
            },
          ],
        },
      ],
      verdicts: [
        {
          changeId: "PR-612",
          cause: "high-defect-1",
          diagnosisVerdict: "confirmed",
          patchVerdict: "valid",
          evidence: "Verified first defect",
          grader: "g1",
        },
        {
          changeId: "PR-612",
          cause: "high-defect-2",
          diagnosisVerdict: "confirmed",
          patchVerdict: "valid",
          evidence: "Verified second defect",
          grader: "g1",
        },
      ],
      missingEvents: [
        {
          changeId: "PR-612",
          expectedKind: "reviewer-run",
          reason: "Second reviewer run was not exported",
        },
      ],
    };
    const traced = traceDataset(dataset);
    expect(traced.changes[0]?.missingEvents).toHaveLength(1);
    expect(
      traced.changes[0]?.findings.every(
        (finding) => finding.missingEvents.length === 0,
      ),
    ).toBe(true);
    const metrics = computeSampleMetrics(
      traced.changes,
      DEFAULT_PROTOCOL,
      "ordinary",
    );
    const highRow = metrics.bySeverity.find((r) => r.severity === "high");
    expect(highRow?.respondingAgentSpend.missingEventCount).toBe(1);
  });
});
