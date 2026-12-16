import { describe, expect, it } from "bun:test";
import {
  type Attempt,
  GradeError,
  type Limits,
  type Verdict,
  gradeStudy,
  readAttempts,
  readLimits,
  readVerdicts,
  sizeBand,
} from "./grade.ts";
import type { GradingPacket } from "./shuffle.ts";
import {
  EVIDENCE,
  contextOf,
  diffOf,
  freeze,
  idOf,
  rawCase,
} from "./test-cases.ts";

const LIMITS: Limits = {
  minCompleteSample: 2,
  maxCost: 2,
  maxLatencyMs: 100_000,
  tolerableFalseAlarms: 1,
  tolerableValidLost: 1,
  minConfirmedAdditions: 1,
};

function claimsFor(numbers: readonly number[]) {
  const claims: Record<string, unknown>[] = [];
  for (const number of numbers) {
    for (const stage of ["blind", "ordinary", "account", "compare"]) {
      claims.push({
        case: idOf(number),
        stage,
        status: "complete",
        latencyMs: 1000,
        cost: 0.01,
      });
    }
  }
  claims.push({
    stage: "grade",
    status: "complete",
    latencyMs: 5000,
    cost: 0.05,
  });
  return claims;
}

function asAttempts(raw: readonly Record<string, unknown>[]): Attempt[] {
  return raw.map((entry) => ({
    case: typeof entry.case === "string" ? entry.case : null,
    stage: entry.stage as Attempt["stage"],
    status: entry.status as Attempt["status"],
    latencyMs: entry.latencyMs as number,
    cost: entry.cost as number,
  }));
}

function verdictsFor(
  packet: GradingPacket,
  verdicts: Record<string, Verdict>,
  omitted: readonly string[] = [],
): Record<string, unknown>[] {
  const raws: Record<string, unknown>[] = [];
  for (const entry of packet.entries) {
    if (omitted.includes(entry.claim)) continue;
    const verdict = verdicts[entry.claim];
    if (verdict === undefined) throw new Error(`no verdict for ${entry.claim}`);
    raws.push({
      id: entry.id,
      verdict,
      evidence: verdict === "unknown" ? [] : ["case:grader"],
    });
  }
  return raws;
}

describe("grade.ts", () => {
  it("reads limits and refuses missing or invalid ones", () => {
    expect(readLimits(LIMITS)).toEqual(LIMITS);
    expect(() => readLimits({ ...LIMITS, maxCost: -1 })).toThrow(GradeError);
    expect(() => readLimits({ minCompleteSample: 2 })).toThrow(GradeError);
    expect(() => readLimits({ ...LIMITS, minCompleteSample: 1.5 })).toThrow(
      GradeError,
    );
  });

  it("assigns change sizes to bands", () => {
    expect(sizeBand(0)).toBe("xs");
    expect(sizeBand(10)).toBe("xs");
    expect(sizeBand(11)).toBe("small");
    expect(sizeBand(50)).toBe("small");
    expect(sizeBand(51)).toBe("medium");
    expect(sizeBand(200)).toBe("medium");
    expect(sizeBand(201)).toBe("large");
  });

  it("reads attempts and refuses unknown stages, statuses or cases", () => {
    const cases = new Map(
      freeze([rawCase({ number: 1 })], { [idOf(1)]: "Account." }, []).cases,
    );
    const attempts = readAttempts(claimsFor([1]), cases, new Set());
    expect(attempts).toHaveLength(5);
    expect(attempts.at(-1)?.case).toBeNull();

    expect(() =>
      readAttempts(
        [
          {
            case: idOf(1),
            stage: "other",
            status: "complete",
            latencyMs: 1,
            cost: 0,
          },
        ],
        cases,
        new Set(),
      ),
    ).toThrow(GradeError);
    expect(() =>
      readAttempts(
        [
          {
            case: idOf(1),
            stage: "blind",
            status: "done",
            latencyMs: 1,
            cost: 0,
          },
        ],
        cases,
        new Set(),
      ),
    ).toThrow(GradeError);
    expect(() =>
      readAttempts(
        [
          {
            case: idOf(9),
            stage: "blind",
            status: "complete",
            latencyMs: 1,
            cost: 0,
          },
        ],
        cases,
        new Set(),
      ),
    ).toThrow(GradeError);
    expect(() =>
      readAttempts(
        [
          {
            stage: "grade",
            case: idOf(1),
            status: "complete",
            latencyMs: 1,
            cost: 0,
          },
        ],
        cases,
        new Set(),
      ),
    ).toThrow(GradeError);
  });

  it("reads verdicts, making missing and duplicate verdicts unknown", () => {
    const frozen = freeze([rawCase({ number: 1 })], { [idOf(1)]: "Account." }, [
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "One.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Two.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Three.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
    ]);
    const entries = frozen.packet.entries;
    const one = entries[0];
    const two = entries[1];
    const three = entries[2];
    if (one === undefined || two === undefined || three === undefined) {
      throw new Error("no entries");
    }
    const result = readVerdicts(
      [
        { id: one.id, verdict: "confirmed", evidence: ["case:a"] },
        { id: one.id, verdict: "confirmed", evidence: ["case:b"] },
        { id: two.id, verdict: "refuted", evidence: ["case:c"] },
      ],
      frozen.packet,
    );
    expect(result.verdicts.get(one.id)).toBe("unknown");
    expect(result.duplicates).toEqual([one.id]);
    expect(result.verdicts.get(two.id)).toBe("refuted");
    expect(result.missing).toEqual([three.id]);
    expect(result.verdicts.get(three.id)).toBe("unknown");
    expect(() =>
      readVerdicts(
        [{ id: "unknown", verdict: "confirmed", evidence: ["x"] }],
        frozen.packet,
      ),
    ).toThrow(GradeError);
    expect(() =>
      readVerdicts(
        [{ id: three.id, verdict: "maybe", evidence: ["x"] }],
        frozen.packet,
      ),
    ).toThrow(GradeError);
    expect(() =>
      readVerdicts(
        [{ id: three.id, verdict: "confirmed", evidence: [] }],
        frozen.packet,
      ),
    ).toThrow(GradeError);
  });

  it("counts confirmed additions, misses, false alarms, retained and unknowns", () => {
    const frozen = freeze(
      [
        rawCase({ number: 1 }),
        rawCase({
          number: 2,
          diff: diffOf(60),
          context: [{ path: "src/orders.ts", text: contextOf(60) }],
        }),
      ],
      { [idOf(1)]: "Account one.", [idOf(2)]: "Account two." },
      [
        {
          case: idOf(1),
          arm: "ordinary",
          class: "accurate-summary",
          claim: "Shared claim.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(1),
          arm: "account",
          class: "accurate-summary",
          claim: "Shared claim.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(1),
          arm: "account",
          class: "omitted-side-effect",
          claim: "Added omission.",
          evidence: [EVIDENCE],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "ordinary",
          class: "scope-creep",
          claim: "Lost finding.",
          evidence: [EVIDENCE],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "ordinary",
          class: "harmless-wording",
          claim: "Avoided alarm.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "account",
          class: "harmless-wording",
          claim: "New alarm.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "account",
          class: "accurate-summary",
          claim: "Unknown claim.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const attempts = asAttempts(claimsFor([1, 2]));
    const verdicts = verdictsFor(frozen.packet, {
      "Shared claim.": "confirmed",
      "Added omission.": "confirmed",
      "Lost finding.": "confirmed",
      "Avoided alarm.": "refuted",
      "New alarm.": "refuted",
      "Unknown claim.": "unknown",
    });
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdicts,
      attempts,
      { ...LIMITS, minConfirmedAdditions: 1, tolerableValidLost: 1 },
    );
    const tally = graded.grading.ordinary;
    expect(tally.pairedCases).toBe(2);
    expect(tally.claims).toBe(7);
    expect(tally.confirmedAdditions).toBe(1);
    expect(tally.misses).toBe(1);
    expect(tally.falseAlarmsIntroduced).toBe(1);
    expect(tally.falseAlarmsAvoided).toBe(1);
    expect(tally.retained).toBe(1);
    expect(tally.unknown).toBe(1);
    expect(tally.unknownOrdinary).toBe(0);
    expect(tally.unknownAccount).toBe(1);
    expect(tally.confirmedOrdinary).toBe(2);
    expect(tally.confirmedAccount).toBe(2);
    expect(tally.refutedOrdinary).toBe(1);
    expect(tally.refutedAccount).toBe(1);
    expect(tally.byClass["omitted-side-effect"].confirmedAdditions).toBe(1);
    expect(tally.byClass["scope-creep"].ordinary.confirmed).toBe(1);
    expect(graded.size.bySize.xs.ordinary).toBe(1);
    expect(graded.size.bySize.medium.ordinary).toBe(1);
  });

  it("keeps known examples apart from ordinary cases", () => {
    const frozen = freeze(
      [rawCase({ number: 1 }), rawCase({ number: 2, known: true })],
      { [idOf(1)]: "Account one.", [idOf(2)]: "Account two." },
      [
        {
          case: idOf(1),
          arm: "account",
          class: "accurate-summary",
          claim: "Ordinary claim.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "account",
          class: "accurate-summary",
          claim: "Known claim.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, {
        "Ordinary claim.": "confirmed",
        "Known claim.": "confirmed",
      }),
      asAttempts(claimsFor([1, 2])),
      LIMITS,
    );
    expect(graded.grading.ordinary.pairedCases).toBe(1);
    expect(graded.grading.ordinary.claims).toBe(1);
    expect(graded.grading.known.pairedCases).toBe(1);
    expect(graded.grading.known.claims).toBe(1);
    expect(graded.size.ordinaryComplete).toBe(1);
    expect(graded.size.knownComplete).toBe(1);
    expect(graded.size.bySize.xs).toEqual({ ordinary: 1, known: 1 });
    expect(graded.grading.ordinary.confirmedAdditions).toBe(1);
    expect(graded.grading.known.confirmedAdditions).toBe(1);
  });

  it("counts latency and cost of failed attempts and retries against limits", () => {
    const frozen = freeze(
      [rawCase({ number: 1 }), rawCase({ number: 2 })],
      { [idOf(1)]: "Account one.", [idOf(2)]: "Account two." },
      [
        {
          case: idOf(1),
          arm: "account",
          class: "accurate-summary",
          claim: "Claim.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const raw = claimsFor([1, 2]);
    raw.push({
      case: idOf(1),
      stage: "blind",
      status: "complete",
      latencyMs: 500,
      cost: 0.01,
    });
    raw.push({
      case: idOf(2),
      stage: "compare",
      status: "failed",
      latencyMs: 2000,
      cost: 0.03,
    });
    const attempts = readAttempts(raw, new Map(frozen.cases), new Set());
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, { "Claim.": "confirmed" }),
      attempts,
      { ...LIMITS, maxCost: 0.1, maxLatencyMs: 20_000 },
    );
    expect(graded.cost.attempts).toBe(11);
    expect(graded.cost.failed).toBe(1);
    expect(graded.cost.retries).toBe(2);
    expect(graded.cost.cost).toBeCloseTo(0.17, 5);
    expect(graded.cost.latencyMs).toBe(15_500);
    expect(graded.cost.gradingLatencyMs).toBe(5000);
    expect(graded.checks.costWithin).toBe(false);
    expect(graded.checks.latencyWithin).toBe(true);
    expect(graded.outcome.outcome).toBe("withhold");
    expect(graded.outcome.reasons.some((line) => line.includes("cost"))).toBe(
      true,
    );
  });

  it("excludes incomplete pairs and claims on them from the paired counts", () => {
    const frozen = freeze(
      [rawCase({ number: 1 }), rawCase({ number: 2 })],
      { [idOf(1)]: "Account one.", [idOf(2)]: "Account two." },
      [
        {
          case: idOf(1),
          arm: "account",
          class: "accurate-summary",
          claim: "Complete claim.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "account",
          class: "accurate-summary",
          claim: "Incomplete claim.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const raw = claimsFor([1, 2]).filter(
      (entry) => !(entry.case === idOf(2) && entry.stage === "account"),
    );
    const attempts = readAttempts(raw, new Map(frozen.cases), new Set());
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, {
        "Complete claim.": "confirmed",
        "Incomplete claim.": "confirmed",
      }),
      attempts,
      LIMITS,
    );
    expect(graded.size.complete).toBe(1);
    expect(graded.size.incomplete).toEqual([
      { case: idOf(2), reasons: ["no account attempt"] },
    ]);
    expect(graded.grading.ordinary.pairedCases).toBe(1);
    expect(graded.grading.ordinary.claims).toBe(1);
    expect(graded.grading.claimsIgnored).toBe(1);
    expect(graded.outcome.outcome).toBe("withhold");
    expect(
      graded.outcome.reasons.some((line) => line.includes("complete sample")),
    ).toBe(true);
  });

  it("acts only when the minimum yield clears and tolerances hold", () => {
    const frozen = freeze(
      [rawCase({ number: 1 }), rawCase({ number: 2 })],
      { [idOf(1)]: "Account one.", [idOf(2)]: "Account two." },
      [
        {
          case: idOf(1),
          arm: "account",
          class: "omitted-side-effect",
          claim: "One addition.",
          evidence: [EVIDENCE],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "account",
          class: "scope-creep",
          claim: "Two addition.",
          evidence: [EVIDENCE],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, {
        "One addition.": "confirmed",
        "Two addition.": "confirmed",
      }),
      asAttempts(claimsFor([1, 2])),
      LIMITS,
    );
    expect(graded.grading.ordinary.confirmedAdditions).toBe(2);
    expect(graded.outcome.outcome).toBe("act");
  });

  it("does not withhold when unknown verdicts match the decisive total", () => {
    const frozen = freeze([rawCase({ number: 1 })], { [idOf(1)]: "Account." }, [
      {
        case: idOf(1),
        arm: "account",
        class: "omitted-side-effect",
        claim: "Confirmed one.",
        evidence: [EVIDENCE],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "scope-creep",
        claim: "Confirmed two.",
        evidence: [EVIDENCE],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Unknown one.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Unknown two.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
    ]);
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, {
        "Confirmed one.": "confirmed",
        "Confirmed two.": "confirmed",
        "Unknown one.": "unknown",
        "Unknown two.": "unknown",
      }),
      asAttempts(claimsFor([1])),
      { ...LIMITS, minCompleteSample: 1, minConfirmedAdditions: 1 },
    );
    expect(graded.grading.ordinary.confirmedAdditions).toBe(2);
    expect(graded.outcome.outcome).toBe("act");
  });

  it("counts a shared claim once when unknown verdicts outnumber decisive ones", () => {
    const frozen = freeze([rawCase({ number: 1 })], { [idOf(1)]: "Account." }, [
      {
        case: idOf(1),
        arm: "ordinary",
        class: "accurate-summary",
        claim: "Shared refuted.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Shared refuted.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Unknown one.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Unknown two.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
    ]);
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, {
        "Shared refuted.": "refuted",
        "Unknown one.": "unknown",
        "Unknown two.": "unknown",
      }),
      asAttempts(claimsFor([1])),
      { ...LIMITS, minCompleteSample: 1, minConfirmedAdditions: 0 },
    );
    expect(graded.grading.ordinary.entriesRefuted).toBe(1);
    expect(graded.grading.ordinary.entriesUnknown).toBe(2);
    expect(graded.outcome.outcome).toBe("withhold");
    expect(
      graded.outcome.reasons.some((line) => line.includes("unknown verdicts")),
    ).toBe(true);
  });

  it("keeps known-example unknowns out of the ordinary withholding decision", () => {
    const frozen = freeze(
      [rawCase({ number: 1 }), rawCase({ number: 2, known: true })],
      { [idOf(1)]: "Account one.", [idOf(2)]: "Account two." },
      [
        {
          case: idOf(1),
          arm: "account",
          class: "omitted-side-effect",
          claim: "One addition.",
          evidence: [EVIDENCE],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "account",
          class: "accurate-summary",
          claim: "Known unknown one.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: idOf(2),
          arm: "account",
          class: "accurate-summary",
          claim: "Known unknown two.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, {
        "One addition.": "confirmed",
        "Known unknown one.": "unknown",
        "Known unknown two.": "unknown",
      }),
      asAttempts(claimsFor([1, 2])),
      { ...LIMITS, minCompleteSample: 1, minConfirmedAdditions: 1 },
    );
    expect(graded.grading.known.entriesUnknown).toBe(2);
    expect(graded.outcome.outcome).toBe("act");
  });

  it("counts only ordinary cases toward the minimum sample", () => {
    const frozen = freeze(
      [rawCase({ number: 1 }), rawCase({ number: 2, known: true })],
      { [idOf(1)]: "Account one.", [idOf(2)]: "Account two." },
      [],
    );
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      [],
      asAttempts(claimsFor([1, 2])),
      LIMITS,
    );
    expect(graded.checks.sampleMet).toBe(false);
    expect(graded.outcome.outcome).toBe("withhold");
  });

  it("adds no yield for a confirmed control and keeps each verdict's evidence", () => {
    const frozen = freeze(
      [rawCase({ number: 1 })],
      { [idOf(1)]: "Account one." },
      [
        {
          case: idOf(1),
          arm: "account",
          class: "accurate-summary",
          claim: "Adds a guard.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, { "Adds a guard.": "confirmed" }),
      asAttempts(claimsFor([1])),
      { ...LIMITS, minCompleteSample: 1 },
    );
    expect(graded.grading.ordinary.confirmedAdditions).toBe(1);
    expect(graded.grading.ordinary.material.confirmedAdditions).toBe(0);
    expect(graded.outcome.outcome).toBe("leave-alone");
    expect(graded.grading.verdicts.records).toEqual([
      {
        id: frozen.packet.entries[0]?.id ?? "",
        verdict: "confirmed",
        evidence: ["case:grader"],
      },
    ]);
  });

  it("counts complete paired cases that raised no claims", () => {
    const frozen = freeze(
      [rawCase({ number: 1 }), rawCase({ number: 2 })],
      { [idOf(1)]: "Account one.", [idOf(2)]: "Account two." },
      [
        {
          case: idOf(1),
          arm: "account",
          class: "omitted-side-effect",
          claim: "One addition.",
          evidence: [EVIDENCE],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, { "One addition.": "confirmed" }),
      asAttempts(claimsFor([1, 2])),
      { ...LIMITS, minConfirmedAdditions: 1 },
    );
    expect(graded.grading.ordinary.pairedCases).toBe(2);
    expect(graded.grading.ordinary.claims).toBe(1);
    expect(graded.outcome.outcome).toBe("act");
  });

  it("reports missing and duplicate verdict ids", () => {
    const frozen = freeze([rawCase({ number: 1 })], { [idOf(1)]: "Account." }, [
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "One.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Two.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Three.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
    ]);
    const byClaim = new Map(
      frozen.packet.entries.map((entry) => [entry.claim, entry.id]),
    );
    const one = byClaim.get("One.");
    const two = byClaim.get("Two.");
    const missing = byClaim.get("Three.");
    if (one === undefined || two === undefined || missing === undefined) {
      throw new Error("missing entries");
    }
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      [
        { id: one, verdict: "confirmed", evidence: ["case:grader"] },
        { id: two, verdict: "confirmed", evidence: ["case:grader"] },
        { id: two, verdict: "confirmed", evidence: ["case:grader"] },
      ],
      asAttempts(claimsFor([1])),
      { ...LIMITS, minCompleteSample: 1 },
    );
    expect(graded.grading.verdicts.missingIds).toEqual([missing]);
    expect(graded.grading.verdicts.duplicateIds).toEqual([two]);
  });

  it("withholds when unknown verdicts outnumber decisive ones", () => {
    const frozen = freeze([rawCase({ number: 1 })], { [idOf(1)]: "Account." }, [
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Unknown one.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: idOf(1),
        arm: "account",
        class: "accurate-summary",
        claim: "Unknown two.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
    ]);
    const graded = gradeStudy(
      frozen.sample,
      frozen.accounts,
      frozen.claims,
      frozen.packet,
      verdictsFor(frozen.packet, {
        "Unknown one.": "unknown",
        "Unknown two.": "unknown",
      }),
      asAttempts(claimsFor([1])),
      { ...LIMITS, minCompleteSample: 1, minConfirmedAdditions: 0 },
    );
    expect(graded.outcome.outcome).toBe("withhold");
    expect(
      graded.outcome.reasons.some((line) => line.includes("unknown verdicts")),
    ).toBe(true);
  });
});
