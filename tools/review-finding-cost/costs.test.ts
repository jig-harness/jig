import { describe, expect, test } from "bun:test";
import { accountCosts } from "./costs.ts";
import { type EvidenceDataset, SCHEMA_VERSION } from "./evidence.ts";
import { evidenceItem, finding, verdict } from "./test-fixtures.ts";
import { traceDataset } from "./trace.ts";

function costDataset(wallTimeMs: number): EvidenceDataset {
  return {
    schemaVersion: SCHEMA_VERSION,
    datasetName: "cost-separation",
    changes: [
      {
        id: "PR-501",
        sample: "ordinary",
        revisions: [
          { id: "r1", round: 1, at: "2026-12-01T10:00:00Z" },
          { id: "r2", round: 2, at: "2026-12-01T18:00:00Z" },
        ],
        reviewerRuns: [
          {
            id: "rr-1",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:05:00Z",
            spendUsd: 0.5,
            spendEstimated: false,
            elapsedWaitMs: 20_000,
          },
          {
            id: "rr-2",
            reviewer: "rev-a",
            revision: "r2",
            round: 2,
            at: "2026-12-01T18:05:00Z",
            spendUsd: 0.4,
            spendEstimated: true,
            elapsedWaitMs: 30_000,
            uncertainty: "estimated from token count",
          },
        ],
        findings: [
          finding(
            "f-rej",
            "r1",
            1,
            "2026-12-01T10:06:00Z",
            "false-null-claim",
            { path: "src/a.ts", line: 10 },
            "medium",
            "actionable-patch",
            true,
            true,
            "Value may be null",
            [
              evidenceItem(
                "ev-a",
                "assertion-only",
                "unverified null check",
                true,
              ),
            ],
          ),
          finding(
            "f-unnec",
            "r1",
            1,
            "2026-12-01T10:07:00Z",
            "unnecessary-lock-rewrite",
            { path: "src/b.ts", line: 20 },
            "high",
            "actionable-patch",
            true,
            true,
            "Needs mutex rewrite",
            [
              evidenceItem(
                "ev-b",
                "assertion-only",
                "no concurrency trace",
                true,
              ),
            ],
          ),
          finding(
            "f-real",
            "r1",
            1,
            "2026-12-01T10:08:00Z",
            "real-overflow",
            { path: "src/b.ts", line: 40 },
            "high",
            "actionable-patch",
            true,
            false,
            "Counter wraps at 32 bits",
            [
              evidenceItem(
                "ev-c",
                "failing-test",
                "reproduces wrap at 2^31",
                false,
              ),
            ],
          ),
        ],
        events: [
          {
            id: "e-rej-ver",
            kind: "verification",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:20:00Z",
            findingIds: ["f-rej"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.9,
            spendEstimated: false,
            humanEffortMinutes: null,
            elapsedWaitMs: wallTimeMs,
          },
          {
            id: "e-rej-disp",
            kind: "disposition",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:30:00Z",
            findingIds: ["f-rej"],
            disposition: "rejected",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.1,
            spendEstimated: false,
            humanEffortMinutes: 4,
            elapsedWaitMs: 5_000,
          },
          {
            id: "e-shared-fix",
            kind: "fix",
            revision: "r2",
            round: 2,
            at: "2026-12-01T17:00:00Z",
            findingIds: ["f-unnec", "f-real"],
            commit: "def5678",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 2.0,
            spendEstimated: false,
            humanEffortMinutes: 15,
            elapsedWaitMs: 60_000,
          },
          {
            id: "e-unnec-revert",
            kind: "revert-or-undo",
            revision: "r2",
            round: 2,
            at: "2026-12-01T17:30:00Z",
            findingIds: ["f-unnec"],
            commit: "fed9876",
            unnecessaryChange: true,
            respondingAgentSpendUsd: 0.7,
            spendEstimated: false,
            humanEffortMinutes: 6,
            elapsedWaitMs: 15_000,
          },
          {
            id: "e-extra-round",
            kind: "extra-round",
            revision: "r2",
            round: 2,
            at: "2026-12-01T18:00:00Z",
            findingIds: ["f-unnec"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.3,
            spendEstimated: false,
            humanEffortMinutes: 3,
            elapsedWaitMs: 40_000,
          },
        ],
      },
    ],
    verdicts: [
      verdict(
        "PR-501",
        "false-null-claim",
        "refuted",
        "unnecessary",
        "Caller enforces non-null invariant",
        "grader-1",
      ),
      verdict(
        "PR-501",
        "unnecessary-lock-rewrite",
        "refuted",
        "harmful",
        "Single-threaded actor; lock rewrite reverted",
        "grader-1",
      ),
      verdict(
        "PR-501",
        "real-overflow",
        "confirmed",
        "valid",
        "Failing test confirmed wrap",
        "grader-1",
      ),
    ],
    missingEvents: [],
  };
}

describe("accountCosts (AC-2)", () => {
  test("never infers observed human effort from wall time and counts shared events once", () => {
    const shortWait = accountCosts(traceDataset(costDataset(1_000)).changes);
    const longWait = accountCosts(
      traceDataset(costDataset(28_800_000)).changes,
    );

    // Changing elapsedWaitMs from 1s to 8h MUST NOT alter humanEffortMinutes!
    expect(shortWait.total.observedHumanEffortMinutes.measuredTotal).toBe(28);
    expect(longWait.total.observedHumanEffortMinutes.measuredTotal).toBe(28);
    expect(longWait.total.observedHumanEffortMinutes.missingCount).toBe(1);
    expect(longWait.total.observedHumanEffortMinutes.complete).toBe(false);
    expect(longWait.total.elapsedWait.observedTotalMs).toBeGreaterThan(
      shortWait.total.elapsedWait.observedTotalMs,
    );

    // Total responding agent spend counts e-shared-fix ONCE (0.9 + 0.1 + 2.0 + 0.7 + 0.3 = 4.0)
    expect(shortWait.total.respondingAgentSpendUsd.measuredTotal).toBeCloseTo(
      4.0,
      6,
    );
    expect(shortWait.total.reviewerSpendUsd.measuredTotal).toBeCloseTo(0.9, 6);
    expect(shortWait.total.reviewerSpendUsd.estimatedCount).toBe(1);
  });

  test("separates rejected investigations, unnecessary changes, and attributable extra rounds", () => {
    const costs = accountCosts(traceDataset(costDataset(60_000)).changes);

    // Rejected investigation: e-rej-ver (0.9) + e-rej-disp (0.1) = 1.0
    expect(costs.rejectedInvestigations.findingCount).toBe(1);
    expect(costs.rejectedInvestigations.refutedCount).toBe(1);
    expect(
      costs.rejectedInvestigations.costs.respondingAgentSpendUsd.measuredTotal,
    ).toBeCloseTo(1.0, 6);

    // Unnecessary change: e-unnec-revert (0.7) is exclusive; e-shared-fix (2.0) crosses boundary with confirmed f-real!
    expect(costs.unnecessaryChanges.findingCount).toBe(1);
    expect(
      costs.unnecessaryChanges.costs.respondingAgentSpendUsd.measuredTotal,
    ).toBeCloseTo(0.7, 6);
    expect(costs.unnecessaryChanges.sharedBoundary.eventCount).toBe(1);
    expect(
      costs.unnecessaryChanges.sharedBoundary.respondingAgentSpendUsd,
    ).toBeCloseTo(2.0, 6);

    // Attributable extra round: e-extra-round (0.3 responding) + rr-2 (0.4 reviewer spend on round 2)
    expect(costs.attributableExtraRounds.eventCount).toBe(1);
    expect(
      costs.attributableExtraRounds.costs.respondingAgentSpendUsd.measuredTotal,
    ).toBeCloseTo(0.3, 6);
    expect(
      costs.attributableExtraRounds.costs.reviewerSpendUsd.measuredTotal,
    ).toBeCloseTo(0.4, 6);
  });

  test("tracks missing measurements on shared boundaries and keeps valid fixes of reverted-then-fixed confirmed defects out of unnecessaryChanges", () => {
    const ds = costDataset(60_000);
    const sharedFix = ds.changes[0]?.events.find(
      (e) => e.id === "e-shared-fix",
    );
    if (sharedFix === undefined) throw new Error("missing shared fix");
    sharedFix.humanEffortMinutes = null;

    // Add a reverted early attempt on confirmed f-real, plus a separate valid fix for f-real.
    ds.changes[0]?.events.push(
      {
        id: "e-real-revert",
        kind: "revert-or-undo",
        revision: "r2",
        round: 2,
        at: "2026-12-01T17:10:00Z",
        findingIds: ["f-real"],
        commit: "rev111",
        unnecessaryChange: true,
        respondingAgentSpendUsd: 0.25,
        spendEstimated: false,
        humanEffortMinutes: 2,
        elapsedWaitMs: 10_000,
      },
      {
        id: "e-real-valid-fix",
        kind: "fix",
        revision: "r2",
        round: 2,
        at: "2026-12-01T17:45:00Z",
        findingIds: ["f-real"],
        commit: "val222",
        unnecessaryChange: false,
        respondingAgentSpendUsd: 1.1,
        spendEstimated: false,
        humanEffortMinutes: 8,
        elapsedWaitMs: 20_000,
      },
    );

    const costs = accountCosts(traceDataset(ds).changes);
    expect(
      costs.unnecessaryChanges.sharedBoundary.missingHumanEffortCount,
    ).toBe(1);
    // Exclusive unnecessary spend = e-unnec-revert (0.7) + e-real-revert (0.25) = 0.95 (NOT e-real-valid-fix 1.1!)
    expect(
      costs.unnecessaryChanges.costs.respondingAgentSpendUsd.measuredTotal,
    ).toBeCloseTo(0.95, 6);
  });

  test("keeps an unflagged revert of a confirmed valid finding out of unnecessaryChanges", () => {
    const ds = costDataset(60_000);
    const revert = ds.changes[0]?.events.find((e) => e.id === "e-unnec-revert");
    if (revert === undefined) throw new Error("missing revert event");
    revert.unnecessaryChange = false;
    revert.findingIds = ["f-real"];
    const costs = accountCosts(traceDataset(ds).changes);
    expect(costs.unnecessaryChanges.eventCount).toBe(0);
    expect(
      costs.unnecessaryChanges.costs.respondingAgentSpendUsd.measuredTotal,
    ).toBe(0);
    expect(costs.unnecessaryChanges.sharedBoundary.eventCount).toBe(1);
  });
});
