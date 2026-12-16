/**
 * Demonstrations on synthetic cases, read through the same path as an
 * observation: freeze the sample, build blind packets, freeze accounts,
 * validate claims, shuffle the grading packet, grade verdicts and report.
 * Each says it is a demonstration; it observes no line.
 */
import {
  DEFAULT_PACKET_OPTIONS,
  blindPacket,
  type BlindPacket,
} from "./packet.ts";
import { selectSample } from "./cases.ts";
import {
  COMPARED_AT,
  EVIDENCE,
  FROZEN_AT,
  caseIdFor,
  headFor,
  rawCaseOf,
} from "./synthetic.ts";
import { type AccountResult, readAccounts } from "./accounts.ts";
import { type Claim, readClaims } from "./claims.ts";
import {
  type Attempt,
  GradeError,
  type Limits,
  gradeStudy,
  readAttempts,
  readLimits,
} from "./grade.ts";
import type { ReportInput } from "./report.ts";
import { type GradingPacket, gradingPacket } from "./shuffle.ts";

export const SCENARIOS = ["caught", "false-alarm", "withheld"] as const;

export type ScenarioName = (typeof SCENARIOS)[number];

export function isScenarioName(value: string): value is ScenarioName {
  return (SCENARIOS as readonly string[]).includes(value);
}

interface RawClaim {
  case: string;
  arm: "ordinary" | "account";
  class: string;
  claim: string;
  evidence: string[];
  comparedAt: string;
}

function claim(
  number: number,
  arm: "ordinary" | "account",
  claimClass: string,
  text: string,
  evidence: string[] = [],
): RawClaim {
  return {
    case: caseIdFor(number),
    arm,
    class: claimClass,
    claim: text,
    evidence,
    comparedAt: COMPARED_AT,
  };
}

function demoAccounts(
  numbers: readonly number[],
): { case: string; text: string; frozenAt: string }[] {
  return numbers.map((number) => ({
    case: caseIdFor(number),
    text: `Observable behaviour for case ${number}: a guard.`,
    frozenAt: FROZEN_AT,
  }));
}

interface ScenarioSpec {
  label: string;
  cases: Record<string, unknown>[];
  accounts: { case: string; text: string; frozenAt: string }[];
  claims: RawClaim[];
  verdicts: Record<string, string>;
  omitVerdicts: string[];
  attempts: Record<string, unknown>[];
  limits: Limits;
}

function defaultAttempts(
  numbers: readonly number[],
  variant: Partial<
    Record<string, { status: string; latencyMs: number; cost: number }>
  > = {},
): Record<string, unknown>[] {
  const attempts: Record<string, unknown>[] = [];
  for (const number of numbers) {
    for (const stage of ["blind", "ordinary", "account", "compare"]) {
      const base = {
        blind: { latencyMs: 1200, cost: 0.01 },
        ordinary: { latencyMs: 1500, cost: 0.02 },
        account: { latencyMs: 1700, cost: 0.03 },
        compare: { latencyMs: 900, cost: 0.005 },
      }[stage] ?? { latencyMs: 0, cost: 0 };
      const change = variant[`${number}:${stage}`];
      attempts.push({
        case: caseIdFor(number),
        stage,
        status: change?.status ?? "complete",
        latencyMs: change?.latencyMs ?? base.latencyMs,
        cost: change?.cost ?? base.cost,
      });
    }
  }
  attempts.push({
    stage: "grade",
    status: variant.grade?.status ?? "complete",
    latencyMs: variant.grade?.latencyMs ?? 5000,
    cost: variant.grade?.cost ?? 0.05,
  });
  return attempts;
}

const ACCURATE = "Adds an empty-cart guard.";
const HARMLESS = "Treats empty orders as a zero total.";
const OMITTED = "Omits that an empty order returns one.";
const SCOPE = "Also rewrites the report view.";
const UNFINISHED = "Claims the migration is complete.";
const FALSE_ALARM = "Rounds totals up.";

const SCENARIO_SPECS: Record<ScenarioName, ScenarioSpec> = {
  caught: {
    label:
      'scenario "caught": four ordinary cases where the account catches three misleading descriptions',
    cases: [
      rawCaseOf({ number: 1, added: 5 }),
      rawCaseOf({ number: 2, added: 20 }),
      rawCaseOf({ number: 3, added: 60 }),
      rawCaseOf({ number: 4, added: 5 }),
    ],
    accounts: demoAccounts([1, 2, 3, 4]),
    claims: [
      claim(1, "ordinary", "accurate-summary", ACCURATE),
      claim(1, "account", "accurate-summary", ACCURATE),
      claim(1, "ordinary", "harmless-wording", HARMLESS),
      claim(1, "account", "harmless-wording", HARMLESS),
      claim(2, "account", "omitted-side-effect", OMITTED, [EVIDENCE]),
      claim(3, "account", "scope-creep", SCOPE, [EVIDENCE]),
      claim(4, "account", "claimed-unfinished", UNFINISHED, [EVIDENCE]),
      claim(4, "ordinary", "omitted-side-effect", FALSE_ALARM, [EVIDENCE]),
    ],
    verdicts: {
      [ACCURATE]: "confirmed",
      [HARMLESS]: "confirmed",
      [OMITTED]: "confirmed",
      [SCOPE]: "confirmed",
      [UNFINISHED]: "confirmed",
      [FALSE_ALARM]: "refuted",
    },
    omitVerdicts: [],
    attempts: defaultAttempts([1, 2, 3, 4]),
    limits: {
      minCompleteSample: 4,
      maxCost: 2,
      maxLatencyMs: 120_000,
      tolerableFalseAlarms: 0,
      tolerableValidLost: 0,
      minConfirmedAdditions: 3,
    },
  },
  "false-alarm": {
    label:
      'scenario "false-alarm": three ordinary cases where the account adds refuted claims',
    cases: [
      rawCaseOf({ number: 1, added: 5 }),
      rawCaseOf({ number: 2, added: 20 }),
      rawCaseOf({ number: 3, added: 60 }),
    ],
    accounts: demoAccounts([1, 2, 3]),
    claims: [
      claim(1, "ordinary", "accurate-summary", ACCURATE),
      claim(1, "account", "accurate-summary", ACCURATE),
      claim(2, "account", "omitted-side-effect", OMITTED, [EVIDENCE]),
      claim(3, "account", "scope-creep", SCOPE, [EVIDENCE]),
      claim(2, "account", "claimed-unfinished", UNFINISHED, [EVIDENCE]),
    ],
    verdicts: {
      [ACCURATE]: "confirmed",
      [OMITTED]: "refuted",
      [SCOPE]: "refuted",
      [UNFINISHED]: "confirmed",
    },
    omitVerdicts: [],
    attempts: defaultAttempts([1, 2, 3]),
    limits: {
      minCompleteSample: 3,
      maxCost: 2,
      maxLatencyMs: 120_000,
      tolerableFalseAlarms: 1,
      tolerableValidLost: 0,
      minConfirmedAdditions: 3,
    },
  },
  withheld: {
    label:
      'scenario "withheld": missing evidence, an incomplete pair and a missing verdict',
    cases: [
      rawCaseOf({ number: 1, added: 5 }),
      rawCaseOf({ number: 2, added: 20 }),
      rawCaseOf({ number: 3, added: 60 }),
      rawCaseOf({ number: 4, added: 5, delegatedMerge: null }),
      rawCaseOf({
        number: 5,
        added: 5,
        descriptions: [
          {
            head: headFor(5),
            at: "2026-11-03T09:00:00Z",
            text: "A later edited description that is never substituted.",
          },
        ],
      }),
      rawCaseOf({ number: 6, added: 5, reviews: [] }),
    ],
    accounts: demoAccounts([1, 2, 3]),
    claims: [
      claim(1, "ordinary", "accurate-summary", ACCURATE),
      claim(1, "account", "accurate-summary", ACCURATE),
      claim(2, "account", "omitted-side-effect", OMITTED, [EVIDENCE]),
    ],
    verdicts: {
      [ACCURATE]: "confirmed",
      [OMITTED]: "confirmed",
    },
    omitVerdicts: [OMITTED],
    attempts: defaultAttempts([1, 2, 3], {
      "3:account": { status: "failed", latencyMs: 800, cost: 0.02 },
    }),
    limits: {
      minCompleteSample: 3,
      maxCost: 2,
      maxLatencyMs: 120_000,
      tolerableFalseAlarms: 0,
      tolerableValidLost: 0,
      minConfirmedAdditions: 3,
    },
  },
};

function verifyVerdicts(
  packet: GradingPacket,
  spec: ScenarioSpec,
): Record<string, unknown>[] {
  const raws: Record<string, unknown>[] = [];
  for (const entry of packet.entries) {
    if (spec.omitVerdicts.includes(entry.claim)) continue;
    const verdict = spec.verdicts[entry.claim];
    if (verdict === undefined) {
      throw new GradeError(`scenario has no verdict for claim: ${entry.claim}`);
    }
    const evidence =
      verdict === "unknown"
        ? []
        : entry.evidence.length > 0
          ? entry.evidence
          : [`case:${entry.case}`];
    raws.push({ id: entry.id, verdict, evidence });
  }
  return raws;
}

/** Build a complete demonstration run through the same path as an observation. */
export function buildScenario(name: ScenarioName): ReportInput {
  const spec = SCENARIO_SPECS[name];
  const sample = selectSample(spec.cases);
  const cases = new Map(sample.cases.map((c) => [c.id, c]));
  const packets = new Map<string, BlindPacket>();
  for (const c of sample.cases) {
    packets.set(c.id, blindPacket(c, DEFAULT_PACKET_OPTIONS));
  }
  const accountRaws = spec.accounts.map((account) => ({
    ...account,
    packet: packets.get(account.case)?.id ?? "missing",
  }));
  const accounts: AccountResult = readAccounts(accountRaws, cases, packets);
  const claims: Claim[] = readClaims(
    spec.claims,
    cases,
    packets,
    accounts.accounts,
  );
  const packet = gradingPacket(claims, 1);
  const verdicts = verifyVerdicts(packet, spec);
  const limits = readLimits(spec.limits);
  const excluded = new Set(sample.missing.map((entry) => entry.case));
  const attempts: Attempt[] = readAttempts(spec.attempts, cases, excluded);
  const graded = gradeStudy(
    sample,
    accounts.accounts,
    claims,
    packet,
    verdicts,
    attempts,
    limits,
  );
  return {
    kind: "demonstration",
    label: spec.label,
    sample,
    packets: [...packets.values()],
    accounts: accounts.accounts,
    accountProblems: accounts.problems,
    claims,
    gradingPacket: packet,
    graded,
    attempts,
    options: DEFAULT_PACKET_OPTIONS,
  };
}
