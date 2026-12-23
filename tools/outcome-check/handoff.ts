/**
 * The delivery goal captured before the intervention and the handoff that
 * links it once to the Procedures outcome record. A goal states the
 * intended effect, scope, baseline, expected direction, tolerance for
 * regressions, comparison window, owner, due date and conditions for
 * reconsidering the decision; a handoff with no goal states why no outcome
 * check is owed.
 *
 * The link is keyed by the repository and the change identity, so
 * replaying a handoff returns the same outcome record and creates no
 * second obligation. Delivery closure stays separate: this record is a
 * promise to check later, never a claim that the result is already known.
 */
import type { Admission, Window } from "./admission.ts";

export type Direction = "increase" | "decrease";

export interface Intervention {
  repository: string;
  change: string;
  atMs: number;
}

export interface Baseline {
  value: number;
  unit: string;
  window: Window;
}

export interface Goal {
  /** The intended effect, in plain language. */
  effect: string;
  /** What the change touches, so the check reads the same scope. */
  scope: string;
  baseline: Baseline;
  direction: Direction;
  /** Share of the baseline magnitude a move must exceed to read as improved or regressed. */
  regressionTolerance: number;
  comparisonWindow: Window;
  /** Who answers for the goal and reads the result. */
  owner: string;
  dueDateMs: number;
  /** When the goal or its owner is reconsidered. */
  reconsider: string[];
}

export interface NoCheckOwed {
  /** Why the change has no measurable product effect to check. */
  reason: string;
}

export interface DeliveryRecord {
  passed: boolean;
  evidence: string[];
}

export type Recommendation = "retain" | "revisit" | "revert";

export interface ReviewRecord {
  reviewer: string;
  /** Teams or groups the reviewer belongs to, checked against the goal's owner. */
  teams?: string[];
  evidence: string[];
  /** What the reviewer recommends, in their own judgement. */
  recommendation?: Recommendation;
}

export type ObservationSource = "live" | "historical-replay";

export interface Observation {
  atMs: number;
  value: number;
  source: ObservationSource;
  /** A finding this observation repeats; a repeat observation reopens it. */
  finding?: string;
  recurrence?: boolean;
}

export interface Finding {
  id: string;
  status: "open" | "closed";
}

export interface Handoff {
  version: 1;
  intervention: Intervention;
  goal?: Goal;
  noCheckOwed?: NoCheckOwed;
  admission?: Admission;
  delivery?: DeliveryRecord;
  observations?: Observation[];
  findings?: Finding[];
  review?: ReviewRecord;
}

export interface CaptureCheck {
  valid: boolean;
  problems: string[];
  /** Whether an outcome check is owed for this handoff. */
  owed: boolean;
  /** The stated reason no outcome check is owed; `null` when one is owed. */
  reason: string | null;
}

function blank(text: string): boolean {
  return text.trim() === "";
}

function validWindow(window: Window): boolean {
  return (
    Number.isFinite(window.fromMs) &&
    Number.isFinite(window.toMs) &&
    window.toMs > window.fromMs
  );
}

function identityProblems(goal: Goal, problems: string[]): void {
  if (blank(goal.effect))
    problems.push("the delivery goal names no intended effect");
  if (blank(goal.scope)) problems.push("the delivery goal names no scope");
  if (blank(goal.owner)) problems.push("the delivery goal names no owner");
}

function baselineProblems(
  goal: Goal,
  intervention: Intervention,
  problems: string[],
): void {
  if (!Number.isFinite(goal.baseline.value))
    problems.push("the baseline has no value");
  if (blank(goal.baseline.unit)) problems.push("the baseline names no unit");
  if (!validWindow(goal.baseline.window))
    problems.push("the baseline window does not end after it starts");
  else if (goal.baseline.window.toMs >= intervention.atMs)
    problems.push("the baseline window does not end before the intervention");
}

function comparisonProblems(
  goal: Goal,
  intervention: Intervention,
  problems: string[],
): void {
  if (goal.direction !== "increase" && goal.direction !== "decrease")
    problems.push("the delivery goal's direction must be increase or decrease");
  if (
    !Number.isFinite(goal.regressionTolerance) ||
    goal.regressionTolerance < 0
  )
    problems.push(
      "the delivery goal's tolerance for regressions must be zero or more",
    );
  if (!validWindow(goal.comparisonWindow))
    problems.push("the comparison window does not end after it starts");
  else if (goal.comparisonWindow.fromMs <= intervention.atMs)
    problems.push(
      "the comparison window does not start after the intervention",
    );
  if (
    !Number.isFinite(goal.dueDateMs) ||
    (validWindow(goal.comparisonWindow) &&
      goal.dueDateMs < goal.comparisonWindow.toMs)
  )
    problems.push("the due date is before the comparison window ends");
  if (
    goal.reconsider.length === 0 ||
    goal.reconsider.some((condition) => blank(condition))
  )
    problems.push(
      "the delivery goal has no conditions for reconsidering the decision",
    );
}

function goalProblems(
  goal: Goal,
  intervention: Intervention,
  problems: string[],
): void {
  identityProblems(goal, problems);
  baselineProblems(goal, intervention, problems);
  comparisonProblems(goal, intervention, problems);
}

/** Check that a handoff captured everything before the intervention or states why no check is owed. */
export function checkCapture(
  handoff: Pick<Handoff, "intervention" | "goal" | "noCheckOwed">,
): CaptureCheck {
  const problems: string[] = [];
  const { intervention, goal, noCheckOwed } = handoff;
  if (blank(intervention.repository))
    problems.push("the intervention names no repository");
  if (blank(intervention.change))
    problems.push("the intervention names no change");
  if (!Number.isFinite(intervention.atMs))
    problems.push("the intervention has no time");
  if (goal !== undefined && noCheckOwed !== undefined)
    problems.push("the handoff has both a goal and a no-check reason");
  if (goal === undefined && noCheckOwed === undefined)
    problems.push(
      "the handoff has neither a goal nor a reason no outcome check is owed",
    );
  if (goal !== undefined) goalProblems(goal, intervention, problems);
  if (noCheckOwed !== undefined && blank(noCheckOwed.reason))
    problems.push("the reason no outcome check is owed is empty");
  if (problems.length > 0)
    return { valid: false, problems, owed: false, reason: null };
  if (noCheckOwed !== undefined)
    return {
      valid: true,
      problems,
      owed: false,
      reason: noCheckOwed.reason.trim(),
    };
  return { valid: true, problems, owed: true, reason: null };
}

export interface OutcomeRecordLink {
  key: string;
  intervention: Intervention;
}

export interface LinkResult {
  key: string;
  created: boolean;
  records: OutcomeRecordLink[];
}

/**
 * The Procedures outcome record's stable key for one intervention. The
 * first `#` ends the repository, whose own `#` is escaped.
 */
export function outcomeRecordKey(intervention: Intervention): string {
  const repository = intervention.repository
    .trim()
    .replaceAll("%", "%25")
    .replaceAll("#", "%23");
  return `${repository}#${intervention.change.trim()}`;
}

/**
 * Link an intervention once to the Procedures outcome record: the first
 * call adds the record, and a replay of the same intervention returns the
 * same record without adding a second obligation.
 */
export function linkIntervention(
  records: readonly OutcomeRecordLink[],
  intervention: Intervention,
): LinkResult {
  const key = outcomeRecordKey(intervention);
  if (records.some((record) => record.key === key))
    return { key, created: false, records: [...records] };
  return {
    key,
    created: true,
    records: [...records, { key, intervention }],
  };
}
