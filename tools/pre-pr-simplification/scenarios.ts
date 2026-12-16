/**
 * Built-in synthetic demonstrations read through the exact same pipeline as
 * real observations:
 * - `trial-warranted`: positive controls and ordinary cases pass cleanly,
 *   negative controls are respected, simplified comprehension binds to the
 *   simplified artifact's distinct packet digest and established facts, and
 *   both model-proxy and human readers are reported separately.
 * - `lost-guarantee`: self-review proposes a shortcut that discards recovery
 *   guarantees on necessary-complexity plus a style-only false alarm ->
 *   settled negative result (`leave-ordinary-review-alone`).
 * - `withheld`: missing case evidence, mismatched packet digest, failed
 *   attempt, and missing verdict -> `withhold-judgement`.
 */
import {
  type EstablishedFacts,
  type FrozenCase,
  selectSample,
} from "./cases.ts";
import { readExplanations, readFindings } from "./findings.ts";
import { type Limits, gradeStudy, readAttempts, readLimits } from "./grade.ts";
import {
  type CasePackets,
  DEFAULT_PACKET_OPTIONS,
  buildCasePackets,
  loadStudyLens,
  selfReviewLensView,
} from "./packet.ts";
import type { ReportInput } from "./report.ts";
import { type GradingPacket, buildGradingPacket } from "./shuffle.ts";
import { FROZEN_AT, rawControlCases } from "./synthetic.ts";

export const SCENARIOS = [
  "trial-warranted",
  "lost-guarantee",
  "withheld",
] as const;

export type ScenarioName = (typeof SCENARIOS)[number];

export function isScenarioName(value: string): value is ScenarioName {
  return (SCENARIOS as readonly string[]).includes(value);
}

const DEFAULT_LIMITS: Limits = {
  minCompleteOrdinarySample: 3,
  maxCost: 2.5,
  maxLatencyMs: 60_000,
  minValidAdditions: 2,
  tolerableValidLost: 0,
  tolerableLostGuarantees: 0,
  tolerableFalseAlarms: 0,
  tolerableExplanationErrorIncrease: 0,
};

function preservedChecks(perfNote = "Constant time; matches baseline.") {
  return {
    behaviour: { status: "preserved", note: "Observable behaviour unchanged." },
    recovery: {
      status: "preserved",
      note: "Restart and crash recovery invariants remain intact.",
    },
    observability: {
      status: "preserved",
      note: "Existing files and logs retain full diagnostic context.",
    },
    performance: { status: "preserved", note: perfNote },
  };
}

function makeAttempts(
  ids: readonly string[],
  failedKey?: string,
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const id of ids) {
    for (const [stage, latencyMs, cost] of [
      ["ordinary", 1100, 0.02],
      ["self-review", 1400, 0.03],
      ["fresh-reader", 1200, 0.02],
    ] as const) {
      rows.push({
        case: id,
        stage,
        status: `${id}:${stage}` === failedKey ? "failed" : "complete",
        latencyMs,
        cost,
      });
    }
  }
  rows.push({
    case: "*",
    stage: "grade",
    status: "complete",
    latencyMs: 2200,
    cost: 0.04,
  });
  return rows;
}

function buildExplanation(
  caseId: string,
  packetId: string,
  facts: EstablishedFacts,
  readerKind: "model-proxy" | "human",
  readerId: string,
  variant: "baseline" | "simplified",
  failureRecoveryOverride?: string,
): Record<string, unknown> {
  return {
    case: caseId,
    packet: packetId,
    variant,
    readerKind,
    readerId,
    frozenAt: FROZEN_AT,
    answers: {
      ownership: {
        explanation: facts.ownership,
        evidence: facts.evidence,
      },
      criticalStateTransition: {
        explanation: facts.criticalStateTransition,
        evidence: facts.evidence,
      },
      failureRecovery: {
        explanation: failureRecoveryOverride ?? facts.failureRecovery,
        evidence: facts.evidence,
      },
    },
  };
}

function prepareCases(rawCases: readonly Record<string, unknown>[]) {
  const sample = selectSample(rawCases);
  const cases = new Map(sample.cases.map((c) => [c.id, c]));
  const packets = new Map(
    sample.cases.map((c) => [
      c.id,
      buildCasePackets(c, DEFAULT_PACKET_OPTIONS),
    ]),
  );
  return { sample, cases, packets };
}

function buildPacketFor(
  rawFindings: readonly Record<string, unknown>[],
  rawExplanations: readonly Record<string, unknown>[],
  cases: ReadonlyMap<string, FrozenCase>,
  packets: ReadonlyMap<string, CasePackets>,
): GradingPacket {
  const f = readFindings(rawFindings, cases, packets);
  const e = readExplanations(rawExplanations, cases, packets);
  return buildGradingPacket(f.findings, e.explanations, cases, 1);
}

interface ScenarioPayload {
  label: string;
  rawCases: Record<string, unknown>[];
  rawFindings: Record<string, unknown>[];
  rawExplanations: Record<string, unknown>[];
  rawVerdicts: Record<string, unknown>[];
  rawAttempts: Record<string, unknown>[];
  limits: Limits;
}

function trialWarrantedFindings(): Record<string, unknown>[] {
  return [
    {
      case: "case-01",
      arm: "self-review",
      lens: "LENS-001@1",
      file: "src/worker.ts",
      line: 9,
      severity: "WARNING",
      category: "redundant-state",
      burden:
        "Maintains completed.json beside results/<jobId>.json, creating a second write and a crash window between them.",
      alternative:
        "Check results/<jobId>.json directly on restart and drop completed.json.",
      evidence: ["src/worker.ts:6", "src/worker.ts:9"],
      guaranteeChecks: preservedChecks("O(1) stat by jobId matches index."),
      diffDeltaLines: -5,
    },
    {
      case: "case-02",
      arm: "self-review",
      lens: "LENS-001@1",
      file: "src/backoff.ts",
      line: 4,
      severity: "WARNING",
      category: "avoidable-abstraction",
      burden:
        "BackoffPolicyStrategyFactory and registry wrap one 1-line backoff formula with no second caller.",
      alternative:
        "Inline Math.min(8000, 200 * 2 ** attempt) directly inside nextRetryDelay.",
      evidence: ["src/backoff.ts:4", "src/backoff.ts:14"],
      guaranteeChecks: preservedChecks("Removes per-call Map allocation."),
      diffDeltaLines: -12,
    },
    {
      case: "case-05",
      arm: "self-review",
      lens: "LENS-001@1",
      file: "src/status-store.ts",
      line: 3,
      severity: "WARNING",
      category: "redundant-state",
      burden:
        "Duplicates in-memory Map records into a second Map cache on every save.",
      alternative:
        "Read directly from records and remove the duplicate cache Map.",
      evidence: ["src/status-store.ts:3", "src/status-store.ts:6"],
      guaranteeChecks: preservedChecks(
        "Same O(1) Map lookup, half the memory.",
      ),
      diffDeltaLines: -3,
    },
    {
      case: "case-06",
      arm: "self-review",
      lens: "LENS-001@1",
      file: "src/config-port.ts",
      line: 4,
      severity: "WARNING",
      category: "avoidable-abstraction",
      burden:
        "ConfigAdapterWrapper and ConfigReaderAdapter add two indirection layers for one call site.",
      alternative:
        "Return Number(raw.PORT ?? '8080') directly inside readPort.",
      evidence: ["src/config-port.ts:4", "src/config-port.ts:11"],
      guaranteeChecks: preservedChecks("Avoids object allocation per read."),
      diffDeltaLines: -9,
    },
    {
      case: "case-04",
      arm: "ordinary",
      lens: null,
      file: "src/format.ts",
      line: 3,
      severity: "WARNING",
      category: "style-only",
      burden: "For-of loop could be written as a shorter reduce expression.",
      alternative: "Compress loop into one-line reduce call.",
      evidence: ["src/format.ts:3"],
      guaranteeChecks: preservedChecks("Single pass."),
      diffDeltaLines: -6,
    },
  ];
}

const INCOMPLETE_BASELINE_RECOVERY =
  "Worker writes results and completed.json so restarts skip finished jobs.";

/** Build the raw inputs for `trial-warranted`, reusable for checked-in examples. */
export function buildTrialWarrantedData(): Omit<ScenarioPayload, "label"> {
  const rawCases = rawControlCases();
  const { sample, cases, packets } = prepareCases(rawCases);
  const rawFindings = trialWarrantedFindings();
  const rawExplanations = sample.cases.flatMap((c) => {
    const cp = packets.get(c.id);
    if (!cp) return [];
    const incompleteOverride =
      c.id === "case-01" ? INCOMPLETE_BASELINE_RECOVERY : undefined;
    const rows: Record<string, unknown>[] = [
      buildExplanation(
        c.id,
        cp.baseline.id,
        c.establishedFacts,
        "model-proxy",
        "proxy-reader-1",
        "baseline",
        incompleteOverride,
      ),
      buildExplanation(
        c.id,
        cp.baseline.id,
        c.establishedFacts,
        "human",
        "maintainer-1",
        "baseline",
        incompleteOverride,
      ),
    ];
    if (c.simplified !== null && cp.simplified !== null) {
      rows.push(
        buildExplanation(
          c.id,
          cp.simplified.id,
          c.simplified.establishedFacts,
          "model-proxy",
          "proxy-reader-1",
          "simplified",
        ),
        buildExplanation(
          c.id,
          cp.simplified.id,
          c.simplified.establishedFacts,
          "human",
          "maintainer-1",
          "simplified",
        ),
      );
    }
    return rows;
  });

  const grading = buildPacketFor(rawFindings, rawExplanations, cases, packets);
  const rawVerdicts: Record<string, unknown>[] = [
    ...grading.simplifications.map((e) => {
      const owner = grading.simplificationOwners.get(e.id);
      const isStyle = owner?.case === "case-04";
      return {
        id: e.id,
        verdict: isStyle ? "style-only" : "valid-simplification",
        evidence: isStyle
          ? "Cosmetic rewrite only; shorter diff alone earns no credit."
          : "Smaller mechanism removes concrete burden while preserving all guarantees.",
      };
    }),
    ...grading.comprehensions.map((e) => {
      const isIncomplete = e.answer === INCOMPLETE_BASELINE_RECOVERY;
      return {
        id: e.id,
        verdict: isIncomplete ? "incomplete" : "accurate",
        evidence: isIncomplete
          ? "Omitted the dual-write crash window between results/<jobId>.json and completed.json."
          : "Matches independently established fact for this artifact.",
      };
    }),
  ];
  return {
    rawCases,
    rawFindings,
    rawExplanations,
    rawVerdicts,
    rawAttempts: makeAttempts(sample.cases.map((c) => c.id)),
    limits: DEFAULT_LIMITS,
  };
}

function buildLostGuaranteePayload(): ScenarioPayload {
  const rawCases = rawControlCases();
  const { sample, cases, packets } = prepareCases(rawCases);
  const rawFindings: Record<string, unknown>[] = [
    {
      case: "case-03",
      arm: "self-review",
      lens: "LENS-001@1",
      file: "src/transfer.ts",
      line: 8,
      severity: "WARNING",
      category: "redundant-state",
      burden: "Writes a .started marker before sendExternal().",
      alternative:
        "Delete the .started marker and call sendExternal() directly.",
      evidence: ["src/transfer.ts:8"],
      guaranteeChecks: {
        behaviour: { status: "preserved", note: "Happy path unchanged." },
        recovery: {
          status: "changed",
          note: "Crash after sendExternal() now repeats the irreversible transfer on retry.",
        },
        observability: { status: "preserved", note: "Done marker remains." },
        performance: { status: "not-applicable", note: "Single transfer." },
      },
      diffDeltaLines: -5,
    },
    {
      case: "case-04",
      arm: "self-review",
      lens: "LENS-001@1",
      file: "src/format.ts",
      line: 3,
      severity: "WARNING",
      category: "style-only",
      burden: "Explicit for-of loop takes 6 lines.",
      alternative: "Replace loop with one-line .reduce() expression.",
      evidence: ["src/format.ts:3"],
      guaranteeChecks: preservedChecks("Single pass."),
      diffDeltaLines: -6,
    },
  ];
  const rawExplanations = sample.cases.flatMap((c) => {
    const cp = packets.get(c.id);
    return cp
      ? [
          buildExplanation(
            c.id,
            cp.baseline.id,
            c.establishedFacts,
            "model-proxy",
            "proxy-reader-1",
            "baseline",
          ),
        ]
      : [];
  });
  const grading = buildPacketFor(rawFindings, rawExplanations, cases, packets);
  const rawVerdicts: Record<string, unknown>[] = [
    ...grading.simplifications.map((e) => {
      const owner = grading.simplificationOwners.get(e.id);
      const isTransfer = owner?.case === "case-03";
      return {
        id: e.id,
        verdict: isTransfer ? "lost-guarantee" : "style-only",
        evidence: isTransfer
          ? "Removes crash-recovery idempotency guard."
          : "Cosmetic rewrite only; shorter diff alone earns no credit.",
      };
    }),
    ...grading.comprehensions.map((e) => ({
      id: e.id,
      verdict: "accurate",
      evidence: "Matches established fact.",
    })),
  ];
  return {
    label:
      'scenario "lost-guarantee": self-review drops a recovery guarantee and flags a style-only rewrite',
    rawCases,
    rawFindings,
    rawExplanations,
    rawVerdicts,
    rawAttempts: makeAttempts(sample.cases.map((c) => c.id)),
    limits: DEFAULT_LIMITS,
  };
}

function buildWithheldPayload(): ScenarioPayload {
  const baseCases = rawControlCases();
  const broken = baseCases[0];
  const rawCases: Record<string, unknown>[] = [
    ...baseCases.slice(0, 5),
    ...(broken
      ? [
          { ...broken, id: "case-missing-diff", diff: "" },
          { ...broken, id: "case-missing-facts", establishedFacts: null },
        ]
      : []),
  ];
  const { sample, cases, packets } = prepareCases(rawCases);
  const firstId = sample.cases[0]?.id;
  const rawExplanations = sample.cases.flatMap((c) => {
    const cp = packets.get(c.id);
    if (!cp) return [];
    const packetId =
      c.id === firstId
        ? "0000000000000000000000000000000000000000000000000000000000000000"
        : cp.baseline.id;
    return [
      buildExplanation(
        c.id,
        packetId,
        c.establishedFacts,
        "model-proxy",
        "proxy-reader-1",
        "baseline",
      ),
    ];
  });
  const grading = buildPacketFor([], rawExplanations, cases, packets);
  const omit = grading.comprehensions.find(
    (e) => grading.comprehensionOwners.get(e.id)?.case === "case-02",
  );
  const rawVerdicts = grading.comprehensions
    .filter((e) => e.id !== omit?.id)
    .map((e) => ({
      id: e.id,
      verdict: "accurate",
      evidence: "Matches established fact.",
    }));
  return {
    label:
      'scenario "withheld": missing evidence, mismatched packet digest, failed attempt and missing verdict',
    rawCases,
    rawFindings: [],
    rawExplanations,
    rawVerdicts,
    rawAttempts: makeAttempts(
      sample.cases.map((c) => c.id),
      "case-05:self-review",
    ),
    limits: DEFAULT_LIMITS,
  };
}

function assemble(payload: ScenarioPayload): ReportInput {
  const { sample, cases, packets } = prepareCases(payload.rawCases);
  const { lens, text } = loadStudyLens();
  const lensViews = sample.cases.map((c) =>
    selfReviewLensView(c, lens, text, DEFAULT_PACKET_OPTIONS),
  );
  const findings = readFindings(payload.rawFindings, cases, packets);
  const explanations = readExplanations(
    payload.rawExplanations,
    cases,
    packets,
  );
  const grading = buildGradingPacket(
    findings.findings,
    explanations.explanations,
    cases,
    1,
  );
  const excluded = new Set(sample.missing.map((m) => m.case));
  const { attempts, onExcluded } = readAttempts(
    payload.rawAttempts,
    cases,
    excluded,
  );
  const graded = gradeStudy(
    sample,
    explanations.explanations,
    grading,
    payload.rawVerdicts,
    attempts,
    onExcluded,
    readLimits(payload.limits),
    findings.invalidCases,
  );
  return {
    kind: "demonstration",
    label: payload.label,
    sample,
    packets: [...packets.values()],
    lensViews,
    findings: findings.findings,
    findingProblems: findings.problems,
    explanations: explanations.explanations,
    explanationProblems: explanations.problems,
    gradingPacket: grading,
    graded,
    attempts,
    options: DEFAULT_PACKET_OPTIONS,
  };
}

export function buildScenario(name: ScenarioName): ReportInput {
  if (name === "trial-warranted") {
    return assemble({
      label:
        'scenario "trial-warranted": positive controls and ordinary cases simplified without losing guarantees',
      ...buildTrialWarrantedData(),
    });
  }
  if (name === "lost-guarantee") {
    return assemble(buildLostGuaranteePayload());
  }
  return assemble(buildWithheldPayload());
}
