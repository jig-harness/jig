import { describe, expect, test } from "bun:test";
import { type EvidenceDataset, SCHEMA_VERSION } from "./evidence.ts";
import { evidenceItem, finding } from "./test-fixtures.ts";
import { traceDataset } from "./trace.ts";

function lifecycleDataset(): EvidenceDataset {
  return {
    schemaVersion: SCHEMA_VERSION,
    datasetName: "lifecycle-edge-cases",
    changes: [
      {
        id: "PR-401",
        sample: "ordinary",
        revisions: [
          { id: "r1", round: 1, at: "2026-12-01T10:00:00Z" },
          { id: "r2", round: 2, at: "2026-12-01T12:00:00Z" },
        ],
        reviewerRuns: [
          {
            id: "rr-1",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:05:00Z",
            spendUsd: 0.4,
            spendEstimated: false,
            elapsedWaitMs: 30_000,
          },
          {
            id: "rr-2",
            reviewer: "rev-a",
            revision: "r2",
            round: 2,
            at: "2026-12-01T12:05:00Z",
            spendUsd: 0.35,
            spendEstimated: false,
            elapsedWaitMs: 25_000,
          },
        ],
        findings: [
          finding(
            "f-1a",
            "r1",
            1,
            "2026-12-01T10:06:00Z",
            "missing-retry-guard",
            { path: "src/worker.ts", line: 42 },
            "high",
            "actionable-patch",
            true,
            false,
            "Duplicate side effect after worker restart",
            [
              evidenceItem(
                "ev-1",
                "code-trace",
                "write occurs before ack without idempotency key",
                false,
              ),
            ],
          ),
          finding(
            "f-1b",
            "r2",
            2,
            "2026-12-01T12:06:00Z",
            "  Missing-Retry-Guard  ",
            { path: "src/queue/worker.ts", line: 88 },
            "high",
            "comment",
            false,
            false,
            "Reraised after refactor: guard still absent on timeout path",
            [
              evidenceItem(
                "ev-1",
                "code-trace",
                "write occurs before ack without idempotency key",
                false,
              ),
              evidenceItem(
                "ev-2",
                "failing-test",
                "restart test executes side effect twice",
                false,
              ),
            ],
          ),
          {
            id: "f-2",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:07:00Z",
            cause: "missing-timeout-cleanup",
            anchor: { path: "src/worker.ts", line: 70 },
            severity: "medium",
            presentation: "actionable-patch",
            proposedPatch: true,
            proofGap: false,
            claim: "Timeout handle leaks when worker aborts",
            evidence: [
              {
                id: "ev-3",
                kind: "code-trace",
                summary: "timer never cleared on early return",
                hasProofGap: false,
              },
            ],
          },
          {
            id: "f-3",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:08:00Z",
            cause: "disputed-cache-ttl",
            anchor: { path: "src/cache.ts", line: 19 },
            severity: "medium",
            presentation: "actionable-patch",
            proposedPatch: true,
            proofGap: true,
            claim: "Cache entry may expire too late",
            evidence: [
              {
                id: "ev-4",
                kind: "assertion-only",
                summary: "TTL looks long without checking caller contract",
                hasProofGap: true,
              },
            ],
          },
        ],
        events: [
          {
            id: "e-ver-1",
            kind: "verification",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:20:00Z",
            findingIds: ["f-1a"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.6,
            spendEstimated: false,
            humanEffortMinutes: 5,
            elapsedWaitMs: 60_000,
          },
          {
            id: "e-shared-fix",
            kind: "fix",
            revision: "r2",
            round: 2,
            at: "2026-12-01T11:30:00Z",
            findingIds: ["f-1a", "f-2"],
            commit: "abc1234",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 1.5,
            spendEstimated: false,
            humanEffortMinutes: 12,
            elapsedWaitMs: 120_000,
          },
          {
            id: "e-disp-1",
            kind: "disposition",
            revision: "r2",
            round: 2,
            at: "2026-12-01T12:15:00Z",
            findingIds: ["f-1b", "f-2"],
            disposition: "addressed",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.2,
            spendEstimated: false,
            humanEffortMinutes: 2,
            elapsedWaitMs: 10_000,
          },
          {
            id: "e-disp-3",
            kind: "disposition",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:40:00Z",
            findingIds: ["f-3"],
            disposition: "addressed",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.5,
            spendEstimated: false,
            humanEffortMinutes: 10,
            elapsedWaitMs: 90_000,
          },
          {
            id: "e-orphan",
            kind: "verification",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:50:00Z",
            findingIds: ["f-missing-id"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.1,
            spendEstimated: false,
            humanEffortMinutes: null,
            elapsedWaitMs: 5_000,
          },
        ],
      },
    ],
    verdicts: [
      {
        changeId: "PR-401",
        cause: "missing-retry-guard",
        diagnosisVerdict: "confirmed",
        patchVerdict: "valid",
        evidence: "Reproduced double write in restart test",
        grader: "grader-1",
      },
      {
        changeId: "PR-401",
        cause: "missing-timeout-cleanup",
        diagnosisVerdict: "confirmed",
        patchVerdict: "valid",
        evidence: "Confirmed timer handle leak",
        grader: "grader-1",
      },
      {
        changeId: "PR-401",
        cause: "disputed-cache-ttl",
        diagnosisVerdict: "disputed",
        patchVerdict: "unknown",
        evidence: "Reviewers disagree on retention SLA",
        grader: "grader-1",
      },
    ],
    missingEvents: [
      {
        changeId: "PR-401",
        cause: "disputed-cache-ttl",
        expectedKind: "verification",
        reason: "Verification log was not exported",
      },
    ],
  };
}

describe("traceDataset (AC-1)", () => {
  test("merges reraises and moved anchors into one finding per (change, cause) and deduplicates repeated evidence", () => {
    const traced = traceDataset(lifecycleDataset());
    expect(traced.findings).toHaveLength(3);

    const retry = traced.findings.find(
      (f) => f.normalizedCause === "missing-retry-guard",
    );
    expect(retry).toBeDefined();
    expect(retry?.appearanceCount).toBe(2);
    expect(retry?.reraiseCount).toBe(1);
    expect(retry?.revisions).toEqual(["r1", "r2"]);
    expect(retry?.rounds).toEqual([1, 2]);
    expect(retry?.anchorMoved).toBe(true);
    expect(retry?.anchors).toEqual([
      { path: "src/worker.ts", line: 42 },
      { path: "src/queue/worker.ts", line: 88 },
    ]);
    expect(retry?.uniqueEvidence).toHaveLength(2);
    expect(retry?.repeatedEvidenceCount).toBe(1);
    expect(retry?.independentStatus).toBe("confirmed");
  });

  test("records shared fixes without duplicating events and surfaces missing and orphan events", () => {
    const traced = traceDataset(lifecycleDataset());
    const retry = traced.findings.find(
      (f) => f.normalizedCause === "missing-retry-guard",
    );
    const timeout = traced.findings.find(
      (f) => f.normalizedCause === "missing-timeout-cleanup",
    );
    expect(retry?.sharedFixIds).toEqual(["e-shared-fix"]);
    expect(timeout?.sharedFixIds).toEqual(["e-shared-fix"]);
    expect(traced.orphanEvents).toHaveLength(1);
    expect(traced.orphanEvents[0]?.eventId).toBe("e-orphan");

    const disputed = traced.findings.find(
      (f) => f.normalizedCause === "disputed-cache-ttl",
    );
    expect(disputed?.disposition).toBe("addressed");
    expect(disputed?.independentStatus).toBe("disputed");
    expect(disputed?.missingEvents.length).toBeGreaterThanOrEqual(2);
  });

  test("preserves cumulative evidence across reraises and surfaces unmatched missing-event notes", () => {
    const ds = lifecycleDataset();
    // Make reraise f-1b an actionable-patch with empty evidence (relying on f-1a's code-trace).
    const reraise = ds.changes[0]?.findings.find((f) => f.id === "f-1b");
    if (reraise === undefined) throw new Error("missing reraise");
    reraise.presentation = "actionable-patch";
    reraise.proposedPatch = true;
    reraise.evidence = [];
    ds.missingEvents.push({
      changeId: "PR-401",
      cause: "unlogged-cause",
      expectedKind: "verification",
      reason: "Finding was deleted before export",
    });

    const traced = traceDataset(ds);
    const retry = traced.findings.find(
      (f) => f.normalizedCause === "missing-retry-guard",
    );
    expect(retry?.actionablePatchHadProofGap).toBe(false);
    expect(
      traced.changes[0]?.missingEvents.some((m) =>
        m.includes("unlogged-cause"),
      ),
    ).toBe(true);
  });
});

describe("unnecessary change detection", () => {
  test("does not treat an unflagged revert of a confirmed valid finding as an unnecessary change", () => {
    const ds: EvidenceDataset = {
      schemaVersion: SCHEMA_VERSION,
      datasetName: "unflagged-revert",
      changes: [
        {
          id: "PR-411",
          sample: "ordinary",
          revisions: [
            { id: "r1", round: 1, at: "2026-12-01T10:00:00Z" },
            { id: "r2", round: 2, at: "2026-12-01T11:00:00Z" },
          ],
          reviewerRuns: [
            {
              id: "rr-1",
              reviewer: "rev-a",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:05:00Z",
              spendUsd: 0.4,
              spendEstimated: false,
              elapsedWaitMs: 10_000,
            },
          ],
          findings: [
            finding(
              "f-1",
              "r1",
              1,
              "2026-12-01T10:06:00Z",
              "valid-reverted-later",
              { path: "src/a.ts", line: 10 },
              "high",
              "actionable-patch",
              true,
              false,
              "Real defect fixed then reverted for release timing",
              [evidenceItem("ev-1", "failing-test", "reproduces", false)],
            ),
          ],
          events: [
            {
              id: "e-ver",
              kind: "verification",
              revision: "r1",
              round: 1,
              at: "2026-12-01T10:10:00Z",
              findingIds: ["f-1"],
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0.2,
              spendEstimated: false,
              humanEffortMinutes: 2,
              elapsedWaitMs: 5_000,
            },
            {
              id: "e-fix",
              kind: "fix",
              revision: "r2",
              round: 2,
              at: "2026-12-01T10:40:00Z",
              findingIds: ["f-1"],
              commit: "fix1",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0.5,
              spendEstimated: false,
              humanEffortMinutes: 4,
              elapsedWaitMs: 8_000,
            },
            {
              id: "e-revert",
              kind: "revert-or-undo",
              revision: "r2",
              round: 2,
              at: "2026-12-01T10:50:00Z",
              findingIds: ["f-1"],
              commit: "rev1",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0.3,
              spendEstimated: false,
              humanEffortMinutes: 3,
              elapsedWaitMs: 6_000,
            },
            {
              id: "e-disp",
              kind: "disposition",
              revision: "r2",
              round: 2,
              at: "2026-12-01T10:55:00Z",
              findingIds: ["f-1"],
              disposition: "addressed",
              unnecessaryChange: false,
              respondingAgentSpendUsd: 0.1,
              spendEstimated: false,
              humanEffortMinutes: 1,
              elapsedWaitMs: 3_000,
            },
          ],
        },
      ],
      verdicts: [
        {
          changeId: "PR-411",
          cause: "valid-reverted-later",
          diagnosisVerdict: "confirmed",
          patchVerdict: "valid",
          evidence: "Independent test confirmed the fix",
          grader: "g1",
        },
      ],
      missingEvents: [],
    };
    const traced = traceDataset(ds);
    const item = traced.findings[0];
    expect(item?.independentStatus).toBe("confirmed");
    expect(item?.patchVerdict).toBe("valid");
    expect(item?.isUnnecessaryChange).toBe(false);
  });
});
