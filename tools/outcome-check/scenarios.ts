/**
 * Demonstrations of the delivery goal handoff on synthetic records: a
 * complete goal improved and retained, a passing deployment with a worse
 * outcome, a missing or changed completed-work denominator, a conflict
 * share that shifted, a repeated observation reopening a finding, a
 * historical replay that settles no live obligation, a pending and an
 * overdue check, and a change that owes no outcome check.
 */
import type { Admission } from "./admission.ts";
import type {
  DeliveryRecord,
  Goal,
  Handoff,
  Intervention,
  Observation,
  Recommendation,
  ReviewRecord,
} from "./handoff.ts";
import { parseMs } from "../../plugin/shared/time.ts";

const T = (text: string) => parseMs(text);

export interface Scenario {
  name: string;
  description: string;
  handoff: Handoff;
  nowMs: number;
}

const intervention = (): Intervention => ({
  repository: "example/app",
  change: "pr#42",
  atMs: T("2026-11-01T00:00:00Z"),
});

function goal(overrides: Partial<Goal> = {}): Goal {
  return {
    effect: "Checkout task completion rises",
    scope: "checkout",
    baseline: {
      value: 0.62,
      unit: "share",
      window: {
        fromMs: T("2026-10-01T00:00:00Z"),
        toMs: T("2026-10-31T00:00:00Z"),
      },
    },
    direction: "increase",
    regressionTolerance: 0.02,
    comparisonWindow: {
      fromMs: T("2026-11-05T00:00:00Z"),
      toMs: T("2026-12-05T00:00:00Z"),
    },
    owner: "example/checkout-team",
    dueDateMs: T("2026-12-10T00:00:00Z"),
    reconsider: ["the baseline changes", "a new product signal is chosen"],
    ...overrides,
  };
}

function admission(overrides: Partial<Admission> = {}): Admission {
  return {
    baseline: {
      conflictShare: 0.1,
      validationWaitMinutes: 20,
      completedWork: 40,
      denominator: "merged pull requests",
    },
    followUp: {
      conflictShare: 0.11,
      validationWaitMinutes: 21,
      completedWork: 42,
      denominator: "merged pull requests",
    },
    ...overrides,
  };
}

const live = (
  value: number,
  extra: Partial<Observation> = {},
): Observation => ({
  atMs: T("2026-11-20T00:00:00Z"),
  value,
  source: "live",
  ...extra,
});

const delivery = (): DeliveryRecord => ({
  passed: true,
  evidence: ["gates", "live verification"],
});

const review = (recommendation: Recommendation): ReviewRecord => ({
  recommendation,
  reviewer: "product-reviewer",
  teams: ["example/product-review"],
  evidence: ["outcome record", "comparison window"],
});

const beforeDue = T("2026-12-06T00:00:00Z");

function handoff(
  goalValue: Goal | undefined,
  observations: Observation[],
  options: {
    admission?: Admission;
    findings?: Handoff["findings"];
    nowMs?: number;
    recommendation?: Recommendation;
  } = {},
): Scenario {
  return {
    name: "",
    description: "",
    handoff: {
      version: 1,
      intervention: intervention(),
      ...(goalValue === undefined ? {} : { goal: goalValue }),
      ...(options.admission === undefined
        ? { admission: admission() }
        : { admission: options.admission }),
      delivery: delivery(),
      observations,
      ...(options.findings === undefined ? {} : { findings: options.findings }),
      review: review(options.recommendation ?? "revisit"),
    },
    nowMs: options.nowMs ?? beforeDue,
  };
}

function make(name: string, description: string, scoped: Scenario): Scenario {
  return { ...scoped, name, description };
}

const scenarioList: Scenario[] = [
  make(
    "improved",
    "a complete goal improved after comparable windows and a passing deployment",
    handoff(goal(), [live(0.67)], { recommendation: "retain" }),
  ),
  make(
    "worse",
    "a passing deployment with a worse outcome, recommended for reverting and never reverted automatically",
    handoff(goal(), [live(0.55)], { recommendation: "revert" }),
  ),
  make(
    "inconclusive",
    "a missing completed-work denominator prevents a verdict",
    handoff(goal(), [live(0.67)], {
      admission: admission({
        followUp: {
          conflictShare: 0.11,
          validationWaitMinutes: 21,
          completedWork: null,
          denominator: null,
        },
      }),
    }),
  ),
  make(
    "changed-denominator",
    "a changed completed-work denominator prevents a verdict",
    handoff(goal(), [live(0.67)], {
      admission: admission({
        followUp: {
          conflictShare: 0.11,
          validationWaitMinutes: 21,
          completedWork: 42,
          denominator: "merged changes",
        },
      }),
    }),
  ),
  make(
    "skewed",
    "a conflict share that moved beyond tolerance prevents a verdict",
    handoff(goal(), [live(0.67)], {
      admission: admission({
        followUp: {
          conflictShare: 0.35,
          validationWaitMinutes: 21,
          completedWork: 42,
          denominator: "merged pull requests",
        },
      }),
    }),
  ),
  make(
    "reopen",
    "a repeat observation reopens a closed finding without triggering its own fix",
    handoff(
      goal(),
      [live(0.67), live(0.66, { finding: "f-1", recurrence: true })],
      {
        findings: [{ id: "f-1", status: "closed" }],
        recommendation: "retain",
      },
    ),
  ),
  make(
    "replay",
    "a historical replay cannot settle a live obligation",
    handoff(goal(), [
      {
        atMs: T("2026-11-20T00:00:00Z"),
        value: 0.67,
        source: "historical-replay",
      },
    ]),
  ),
  make(
    "pending",
    "no live observation before the due date",
    handoff(goal(), []),
  ),
  make(
    "overdue",
    "no live observation after the due date",
    handoff(goal(), [], { nowMs: T("2026-12-12T00:00:00Z") }),
  ),
  make(
    "no-check",
    "a change with no measurable product effect states why no outcome check is owed",
    {
      name: "",
      description: "",
      handoff: {
        version: 1,
        intervention: intervention(),
        noCheckOwed: {
          reason: "internal refactor with no observable product effect",
        },
      },
      nowMs: beforeDue,
    },
  ),
];

export const SCENARIOS: readonly Scenario[] = scenarioList;

/** A demonstration name that no scenario carries. */
class UnknownScenarioError extends Error {
  override name = "UnknownScenarioError";
  readonly code = "unknown-scenario";
}

/** One named demonstration, or a refusal when no demonstration has that name. */
export function scenario(name: string): Scenario {
  const found = SCENARIOS.find((item) => item.name === name);
  if (found === undefined)
    throw new UnknownScenarioError(`unknown scenario: ${name}`);
  return found;
}
