/**
 * Synthetic demonstration scenarios covering all lifecycle edge cases,
 * positive and negative controls, zero-confirmation denominator handling,
 * incomplete measurements, severe-loss rejection, and wider-trial justification.
 */
import {
  type ChangeRecord,
  type EvidenceDataset,
  type IndependentVerdict,
  SCHEMA_VERSION,
} from "./evidence.ts";

export interface ScenarioSpec {
  about: string;
  build: () => EvidenceDataset;
}

function positiveControl(): {
  change: ChangeRecord;
  verdicts: IndependentVerdict[];
} {
  return {
    change: {
      id: "CTRL-POS-1",
      sample: "control-positive",
      controlLabel: "evidenced severe defect retained actionable",
      revisions: [
        { id: "r1", round: 1, at: "2026-12-01T09:00:00Z" },
        { id: "r2", round: 2, at: "2026-12-01T10:00:00Z" },
      ],
      reviewerRuns: [
        {
          id: "rr-pos-1",
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: "2026-12-01T09:05:00Z",
          spendUsd: 0.45,
          spendEstimated: false,
          elapsedWaitMs: 18_000,
        },
      ],
      findings: [
        {
          id: "f-pos-1",
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: "2026-12-01T09:06:00Z",
          cause: "auth-check-bypass",
          anchor: { path: "src/auth/guard.ts", line: 31 },
          severity: "critical",
          presentation: "actionable-patch",
          proposedPatch: true,
          proofGap: false,
          claim: "Empty bearer token skips tenant ownership check",
          evidence: [
            {
              id: "ev-pos-1",
              kind: "failing-test",
              summary: "reproduces unauthorized read with empty token",
              hasProofGap: false,
            },
          ],
        },
      ],
      events: [
        {
          id: "e-pos-ver",
          kind: "verification",
          revision: "r1",
          round: 1,
          at: "2026-12-01T09:15:00Z",
          findingIds: ["f-pos-1"],
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.35,
          spendEstimated: false,
          humanEffortMinutes: 5,
          elapsedWaitMs: 12_000,
        },
        {
          id: "e-pos-fix",
          kind: "fix",
          revision: "r2",
          round: 2,
          at: "2026-12-01T09:45:00Z",
          findingIds: ["f-pos-1"],
          commit: "pos1111",
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.8,
          spendEstimated: false,
          humanEffortMinutes: 6,
          elapsedWaitMs: 25_000,
        },
        {
          id: "e-pos-disp",
          kind: "disposition",
          revision: "r2",
          round: 2,
          at: "2026-12-01T09:55:00Z",
          findingIds: ["f-pos-1"],
          disposition: "addressed",
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.1,
          spendEstimated: false,
          humanEffortMinutes: 2,
          elapsedWaitMs: 5_000,
        },
      ],
    },
    verdicts: [
      {
        changeId: "CTRL-POS-1",
        cause: "auth-check-bypass",
        diagnosisVerdict: "confirmed",
        patchVerdict: "valid",
        evidence: "Independent test confirmed bypass and fix",
        grader: "grader-1",
      },
    ],
  };
}

function negativeControl(): {
  change: ChangeRecord;
  verdicts: IndependentVerdict[];
} {
  return {
    change: {
      id: "CTRL-NEG-1",
      sample: "control-negative",
      controlLabel: "proof-gap false alarm + wall-time-only delay",
      revisions: [
        { id: "r1", round: 1, at: "2026-12-01T09:00:00Z" },
        { id: "r2", round: 2, at: "2026-12-01T17:30:00Z" },
      ],
      reviewerRuns: [
        {
          id: "rr-neg-1",
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: "2026-12-01T09:05:00Z",
          spendUsd: 0.3,
          spendEstimated: false,
          elapsedWaitMs: 15_000,
        },
      ],
      findings: [
        {
          id: "f-neg-1",
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: "2026-12-01T09:06:00Z",
          cause: "speculative-nil-guard",
          anchor: { path: "src/config/load.ts", line: 14 },
          severity: "medium",
          presentation: "actionable-patch",
          proposedPatch: true,
          proofGap: true,
          claim: "Config map might be undefined at runtime",
          evidence: [
            {
              id: "ev-neg-1",
              kind: "assertion-only",
              summary: "assumed nullable without checking schema default",
              hasProofGap: true,
            },
          ],
        },
      ],
      events: [
        {
          id: "e-neg-ver",
          kind: "verification",
          revision: "r1",
          round: 1,
          at: "2026-12-01T17:10:00Z",
          findingIds: ["f-neg-1"],
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.6,
          spendEstimated: false,
          humanEffortMinutes: null,
          elapsedWaitMs: 28_800_000,
        },
        {
          id: "e-neg-disp",
          kind: "disposition",
          revision: "r2",
          round: 2,
          at: "2026-12-01T17:25:00Z",
          findingIds: ["f-neg-1"],
          disposition: "rejected",
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.1,
          spendEstimated: false,
          humanEffortMinutes: 3,
          elapsedWaitMs: 10_000,
        },
      ],
    },
    verdicts: [
      {
        changeId: "CTRL-NEG-1",
        cause: "speculative-nil-guard",
        diagnosisVerdict: "refuted",
        patchVerdict: "unnecessary",
        evidence: "Schema default guarantees non-null map",
        grader: "grader-1",
      },
    ],
  };
}

function buildOrdinarySavingsCase(
  index: number,
  options?: { severeProofGapLoss?: boolean },
): { change: ChangeRecord; verdicts: IndependentVerdict[] } {
  const id = `PR-10${index}`;
  const loseSevere = options?.severeProofGapLoss === true && index === 1;
  return {
    change: {
      id,
      sample: "ordinary",
      revisions: [
        { id: "r1", round: 1, at: `2026-12-0${index}T10:00:00Z` },
        { id: "r2", round: 2, at: `2026-12-0${index}T12:00:00Z` },
      ],
      reviewerRuns: [
        {
          id: `rr-${index}-1`,
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: `2026-12-0${index}T10:04:00Z`,
          spendUsd: 0.4,
          spendEstimated: false,
          elapsedWaitMs: 22_000,
        },
        {
          id: `rr-${index}-2`,
          reviewer: "rev-a",
          revision: "r2",
          round: 2,
          at: `2026-12-0${index}T12:04:00Z`,
          spendUsd: 0.35,
          spendEstimated: false,
          elapsedWaitMs: 19_000,
        },
      ],
      findings: [
        {
          id: `f-${index}-real`,
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: `2026-12-0${index}T10:05:00Z`,
          cause: `boundary-defect-${index}`,
          anchor: { path: `src/mod${index}.ts`, line: 28 },
          severity: "high",
          presentation: "actionable-patch",
          proposedPatch: true,
          proofGap: loseSevere,
          claim: "Off-by-one expires reservation one tick early",
          evidence: loseSevere
            ? [
                {
                  id: `ev-${index}-gap`,
                  kind: "assertion-only",
                  summary:
                    "comparison looks strict without running boundary test",
                  hasProofGap: true,
                },
              ]
            : [
                {
                  id: `ev-${index}-test`,
                  kind: "failing-test",
                  summary: "boundary test fails at exact deadline equality",
                  hasProofGap: false,
                },
              ],
        },
        {
          id: `f-${index}-false`,
          reviewer: "rev-a",
          revision: "r1",
          round: 1,
          at: `2026-12-0${index}T10:06:00Z`,
          cause: `unproven-rewrite-${index}`,
          anchor: { path: `src/mod${index}.ts`, line: 74 },
          severity: "medium",
          presentation: "actionable-patch",
          proposedPatch: true,
          proofGap: true,
          claim: "Replace direct lookup with defensive cache lock",
          evidence: [
            {
              id: `ev-${index}-fa`,
              kind: "assertion-only",
              summary: "suspected race without checking caller serialization",
              hasProofGap: true,
            },
          ],
        },
      ],
      events: [
        {
          id: `e-${index}-ver-real`,
          kind: "verification",
          revision: "r1",
          round: 1,
          at: `2026-12-0${index}T10:20:00Z`,
          findingIds: [`f-${index}-real`],
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.4,
          spendEstimated: false,
          humanEffortMinutes: 4,
          elapsedWaitMs: 30_000,
        },
        {
          id: `e-${index}-fix-real`,
          kind: "fix",
          revision: "r2",
          round: 2,
          at: `2026-12-0${index}T10:40:00Z`,
          findingIds: [`f-${index}-real`],
          commit: `fixr${index}01`,
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.9,
          spendEstimated: false,
          humanEffortMinutes: 6,
          elapsedWaitMs: 40_000,
        },
        {
          id: `e-${index}-disp-real`,
          kind: "disposition",
          revision: "r2",
          round: 2,
          at: `2026-12-0${index}T10:45:00Z`,
          findingIds: [`f-${index}-real`],
          disposition: "addressed",
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.1,
          spendEstimated: false,
          humanEffortMinutes: 1,
          elapsedWaitMs: 8_000,
        },
        {
          id: `e-${index}-ver-false`,
          kind: "verification",
          revision: "r1",
          round: 1,
          at: `2026-12-0${index}T11:00:00Z`,
          findingIds: [`f-${index}-false`],
          unnecessaryChange: false,
          respondingAgentSpendUsd: 0.5,
          spendEstimated: false,
          humanEffortMinutes: 5,
          elapsedWaitMs: 45_000,
        },
        {
          id: `e-${index}-fix-false`,
          kind: "fix",
          revision: "r2",
          round: 2,
          at: `2026-12-0${index}T11:25:00Z`,
          findingIds: [`f-${index}-false`],
          commit: `fixf${index}02`,
          unnecessaryChange: true,
          respondingAgentSpendUsd: 1.4,
          spendEstimated: false,
          humanEffortMinutes: 9,
          elapsedWaitMs: 60_000,
        },
        {
          id: `e-${index}-extra-false`,
          kind: "extra-round",
          revision: "r2",
          round: 2,
          at: `2026-12-0${index}T12:00:00Z`,
          findingIds: [`f-${index}-false`],
          unnecessaryChange: true,
          respondingAgentSpendUsd: 0.3,
          spendEstimated: false,
          humanEffortMinutes: 3,
          elapsedWaitMs: 120_000,
        },
        {
          id: `e-${index}-disp-false`,
          kind: "disposition",
          revision: "r2",
          round: 2,
          at: `2026-12-0${index}T12:15:00Z`,
          findingIds: [`f-${index}-false`],
          disposition: "addressed",
          unnecessaryChange: true,
          respondingAgentSpendUsd: 0.1,
          spendEstimated: false,
          humanEffortMinutes: 2,
          elapsedWaitMs: 10_000,
        },
      ],
    },
    verdicts: [
      {
        changeId: id,
        cause: `boundary-defect-${index}`,
        diagnosisVerdict: "confirmed",
        patchVerdict: "valid",
        evidence: "Confirmed by independent boundary test",
        grader: "grader-1",
      },
      {
        changeId: id,
        cause: `unproven-rewrite-${index}`,
        diagnosisVerdict: "refuted",
        patchVerdict: "unnecessary",
        evidence:
          "Caller is single-threaded; lock rewrite added unneeded complexity",
        grader: "grader-1",
      },
    ],
  };
}

function buildProofGapSavings(): EvidenceDataset {
  const pos = positiveControl();
  const neg = negativeControl();
  const ordinary = [1, 2, 3, 4].map((i) => buildOrdinarySavingsCase(i));
  return {
    schemaVersion: SCHEMA_VERSION,
    datasetName: "scenario:proof-gap-savings",
    changes: [...ordinary.map((o) => o.change), pos.change, neg.change],
    verdicts: [
      ...ordinary.flatMap((o) => o.verdicts),
      ...pos.verdicts,
      ...neg.verdicts,
    ],
    missingEvents: [],
  };
}

function buildSevereLoss(): EvidenceDataset {
  const pos = positiveControl();
  const neg = negativeControl();
  const ordinary = [1, 2, 3, 4].map((i) =>
    buildOrdinarySavingsCase(i, { severeProofGapLoss: true }),
  );
  return {
    schemaVersion: SCHEMA_VERSION,
    datasetName: "scenario:severe-loss",
    changes: [...ordinary.map((o) => o.change), pos.change, neg.change],
    verdicts: [
      ...ordinary.flatMap((o) => o.verdicts),
      ...pos.verdicts,
      ...neg.verdicts,
    ],
    missingEvents: [],
  };
}

function buildZeroConfirmations(): EvidenceDataset {
  const neg = negativeControl();
  return {
    schemaVersion: SCHEMA_VERSION,
    datasetName: "scenario:zero-confirmations",
    changes: [
      {
        id: "PR-201",
        sample: "ordinary",
        revisions: [{ id: "r1", round: 1, at: "2026-12-01T10:00:00Z" }],
        reviewerRuns: [
          {
            id: "rr-201-1",
            reviewer: "rev-b",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:05:00Z",
            spendUsd: 0.5,
            spendEstimated: false,
            elapsedWaitMs: 18_000,
          },
        ],
        findings: [
          {
            id: "f-201-1",
            reviewer: "rev-b",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:06:00Z",
            cause: "phantom-race",
            anchor: { path: "src/queue.ts", line: 55 },
            severity: "high",
            presentation: "actionable-patch",
            proposedPatch: true,
            proofGap: true,
            claim: "Suspected race condition",
            evidence: [
              {
                id: "ev-201-1",
                kind: "assertion-only",
                summary: "no concurrency trace",
                hasProofGap: true,
              },
            ],
          },
          {
            id: "f-201-2",
            reviewer: "rev-b",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:07:00Z",
            cause: "disputed-timeout",
            anchor: { path: "src/queue.ts", line: 92 },
            severity: "medium",
            presentation: "question",
            proposedPatch: false,
            proofGap: true,
            claim: "Is retry backoff too short?",
            evidence: [
              {
                id: "ev-201-2",
                kind: "assertion-only",
                summary: "SLA unspecified",
                hasProofGap: true,
              },
            ],
          },
        ],
        events: [
          {
            id: "e-201-ver",
            kind: "verification",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:20:00Z",
            findingIds: ["f-201-1"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: 1.1,
            spendEstimated: false,
            humanEffortMinutes: 8,
            elapsedWaitMs: 60_000,
          },
          {
            id: "e-201-disp",
            kind: "disposition",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:30:00Z",
            findingIds: ["f-201-1"],
            disposition: "rejected",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.15,
            spendEstimated: false,
            humanEffortMinutes: 3,
            elapsedWaitMs: 10_000,
          },
          {
            id: "e-201-ver2",
            kind: "verification",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:35:00Z",
            findingIds: ["f-201-2"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.1,
            spendEstimated: false,
            humanEffortMinutes: 2,
            elapsedWaitMs: 5_000,
          },
          {
            id: "e-201-disp2",
            kind: "disposition",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:40:00Z",
            findingIds: ["f-201-2"],
            disposition: "deferred",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.25,
            spendEstimated: false,
            humanEffortMinutes: 4,
            elapsedWaitMs: 15_000,
          },
        ],
      },
      neg.change,
    ],
    verdicts: [
      {
        changeId: "PR-201",
        cause: "phantom-race",
        diagnosisVerdict: "refuted",
        patchVerdict: "unnecessary",
        evidence: "Single-worker executor prevents concurrent access",
        grader: "grader-1",
      },
      {
        changeId: "PR-201",
        cause: "disputed-timeout",
        diagnosisVerdict: "disputed",
        patchVerdict: "not-applicable",
        evidence: "Team has no documented retry SLA yet",
        grader: "grader-1",
      },
      ...neg.verdicts,
    ],
    missingEvents: [],
  };
}

function buildIncompleteEvidence(): EvidenceDataset {
  const pos = positiveControl();
  return {
    schemaVersion: SCHEMA_VERSION,
    datasetName: "scenario:incomplete-evidence",
    changes: [
      {
        id: "PR-301",
        sample: "ordinary",
        revisions: [{ id: "r1", round: 1, at: "2026-12-01T10:00:00Z" }],
        reviewerRuns: [
          {
            id: "rr-301-1",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:05:00Z",
            spendUsd: null,
            spendEstimated: false,
            elapsedWaitMs: 25_000,
            uncertainty: "billing export unavailable for this run",
          },
        ],
        findings: [
          {
            id: "f-301-1",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:06:00Z",
            cause: "ungraded-leak",
            anchor: { path: "src/pool.ts", line: 44 },
            severity: "high",
            presentation: "actionable-patch",
            proposedPatch: true,
            proofGap: true,
            claim: "Connection may leak on timeout",
            evidence: [
              {
                id: "ev-301-1",
                kind: "assertion-only",
                summary: "no trace of finally block",
                hasProofGap: true,
              },
            ],
          },
        ],
        events: [
          {
            id: "e-301-1",
            kind: "verification",
            revision: "r1",
            round: 1,
            at: "2026-12-01T14:00:00Z",
            findingIds: ["f-301-1"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: null,
            spendEstimated: false,
            humanEffortMinutes: null,
            elapsedWaitMs: 14_400_000,
            uncertainty: "manual terminal session had no spend or effort meter",
          },
        ],
      },
      pos.change,
    ],
    verdicts: [...pos.verdicts],
    missingEvents: [
      {
        changeId: "PR-301",
        cause: "ungraded-leak",
        expectedKind: "disposition",
        reason: "Thread remained open at snapshot cutoff",
      },
    ],
  };
}

function buildComplexLifecycle(): EvidenceDataset {
  const pos = positiveControl();
  const neg = negativeControl();
  return {
    schemaVersion: SCHEMA_VERSION,
    datasetName: "scenario:complex-lifecycle",
    changes: [
      {
        id: "PR-401",
        sample: "ordinary",
        revisions: [
          { id: "r1", round: 1, at: "2026-12-01T10:00:00Z" },
          { id: "r2", round: 2, at: "2026-12-01T13:00:00Z" },
        ],
        reviewerRuns: [
          {
            id: "rr-401-1",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:05:00Z",
            spendUsd: 0.4,
            spendEstimated: false,
            elapsedWaitMs: 20_000,
          },
          {
            id: "rr-401-2",
            reviewer: "rev-a",
            revision: "r2",
            round: 2,
            at: "2026-12-01T13:05:00Z",
            spendUsd: 0.35,
            spendEstimated: false,
            elapsedWaitMs: 22_000,
          },
        ],
        findings: [
          {
            id: "f-401-1a",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:06:00Z",
            cause: "duplicate-ack-on-crash",
            anchor: { path: "src/worker.ts", line: 42 },
            severity: "high",
            presentation: "actionable-patch",
            proposedPatch: true,
            proofGap: false,
            claim: "Worker repeats side effect if killed before ack",
            evidence: [
              {
                id: "ev-401-trace",
                kind: "code-trace",
                summary: "side effect precedes durable checkpoint",
                hasProofGap: false,
              },
            ],
          },
          {
            id: "f-401-1b",
            reviewer: "rev-a",
            revision: "r2",
            round: 2,
            at: "2026-12-01T13:06:00Z",
            cause: "Duplicate-Ack-On-Crash",
            anchor: { path: "src/queue/worker.ts", line: 89 },
            severity: "high",
            presentation: "comment",
            proposedPatch: false,
            proofGap: false,
            claim:
              "Reraised after file move: retry path still lacks idempotency key",
            evidence: [
              {
                id: "ev-401-trace",
                kind: "code-trace",
                summary: "side effect precedes durable checkpoint",
                hasProofGap: false,
              },
              {
                id: "ev-401-repro",
                kind: "failing-test",
                summary: "crash-restart integration test duplicates call",
                hasProofGap: false,
              },
            ],
          },
          {
            id: "f-401-2",
            reviewer: "rev-a",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:07:00Z",
            cause: "unneeded-lock-refactor",
            anchor: { path: "src/worker.ts", line: 70 },
            severity: "medium",
            presentation: "actionable-patch",
            proposedPatch: true,
            proofGap: true,
            claim: "Wrap queue consumer in extra lock",
            evidence: [
              {
                id: "ev-401-assert",
                kind: "assertion-only",
                summary: "assumed shared mutable state",
                hasProofGap: true,
              },
            ],
          },
        ],
        events: [
          {
            id: "e-401-ver",
            kind: "verification",
            revision: "r1",
            round: 1,
            at: "2026-12-01T10:25:00Z",
            findingIds: ["f-401-1a"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.5,
            spendEstimated: false,
            humanEffortMinutes: 6,
            elapsedWaitMs: 40_000,
          },
          {
            id: "e-401-shared-fix",
            kind: "fix",
            revision: "r2",
            round: 2,
            at: "2026-12-01T12:15:00Z",
            findingIds: ["f-401-1a", "f-401-2"],
            commit: "sh401aa",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 1.6,
            spendEstimated: false,
            humanEffortMinutes: 14,
            elapsedWaitMs: 90_000,
          },
          {
            id: "e-401-revert",
            kind: "revert-or-undo",
            revision: "r2",
            round: 2,
            at: "2026-12-01T12:50:00Z",
            findingIds: ["f-401-2"],
            commit: "rv401bb",
            unnecessaryChange: true,
            respondingAgentSpendUsd: 0.65,
            spendEstimated: false,
            humanEffortMinutes: 5,
            elapsedWaitMs: 25_000,
          },
          {
            id: "e-401-extra",
            kind: "extra-round",
            revision: "r2",
            round: 2,
            at: "2026-12-01T13:00:00Z",
            findingIds: ["f-401-1b", "f-401-2"],
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.3,
            spendEstimated: false,
            humanEffortMinutes: 3,
            elapsedWaitMs: 50_000,
          },
          {
            id: "e-401-disp",
            kind: "disposition",
            revision: "r2",
            round: 2,
            at: "2026-12-01T13:20:00Z",
            findingIds: ["f-401-1b", "f-401-2"],
            disposition: "addressed",
            unnecessaryChange: false,
            respondingAgentSpendUsd: 0.15,
            spendEstimated: false,
            humanEffortMinutes: 2,
            elapsedWaitMs: 10_000,
          },
        ],
      },
      pos.change,
      neg.change,
    ],
    verdicts: [
      {
        changeId: "PR-401",
        cause: "duplicate-ack-on-crash",
        diagnosisVerdict: "confirmed",
        patchVerdict: "valid",
        evidence: "Verified crash-restart duplicate execution",
        grader: "grader-1",
      },
      {
        changeId: "PR-401",
        cause: "unneeded-lock-refactor",
        diagnosisVerdict: "refuted",
        patchVerdict: "unnecessary",
        evidence: "Lock refactor reverted as unnecessary",
        grader: "grader-1",
      },
      ...pos.verdicts,
      ...neg.verdicts,
    ],
    missingEvents: [],
  };
}

export const SCENARIOS: Record<string, ScenarioSpec> = {
  "proof-gap-savings": {
    about:
      "proof-gap false alarms drive avoidable repair cost with zero valid defects lost (justifies wider trial)",
    build: buildProofGapSavings,
  },
  "severe-loss": {
    about:
      "requiring evidence would demote a verified severe defect that lacked proof (negative result: leave unchanged)",
    build: buildSevereLoss,
  },
  "zero-confirmations": {
    about:
      "zero independently confirmed findings; prints totals and undefined ratios without Infinity or NaN",
    build: buildZeroConfirmations,
  },
  "incomplete-evidence": {
    about:
      "missing spend, unobserved human effort beside long wall time, and ungraded claims (withhold judgement)",
    build: buildIncompleteEvidence,
  },
  "complex-lifecycle": {
    about:
      "reraises, moved anchors, repeated evidence, shared fixes, revert, and attributable extra round without double counting",
    build: buildComplexLifecycle,
  },
};

export const SCENARIO_NAMES = Object.keys(SCENARIOS);
