/**
 * The outcome check's verdict. A live observation inside the comparison
 * window is compared with the baseline once the window has ended: movement
 * in the expected direction is improved, movement the wrong way beyond the
 * regression tolerance is regressed, and anything else is inconclusive.
 * Before a live observation exists the check is pending until its due
 * date and overdue after it. A historical replay is reported beside a
 * live obligation and never settles one, and an incomparable admission
 * window prevents a verdict.
 *
 * A repeat observation that names a closed finding reopens it as a
 * recurrence; it triggers no fix of its own and creates no new
 * intervention.
 */
import {
  type Admission,
  type AdmissionCheck,
  type AdmissionLimits,
  checkAdmission,
} from "./admission.ts";
import type { Finding, Goal, Observation } from "./handoff.ts";

export type Status =
  | "pending"
  | "overdue"
  | "improved"
  | "regressed"
  | "inconclusive";

export interface Verdict {
  status: Status;
  reason: string;
  /** Mean live outcome inside the comparison window; `null` without one. */
  outcomeValue: number | null;
  liveObservations: number;
  historicalReplayed: number;
  admission: AdmissionCheck;
}

export interface ReopenResult {
  reopened: string[];
  fixesTriggered: 0;
}

function inWindow(observation: Observation, goal: Goal): boolean {
  return (
    observation.atMs >= goal.comparisonWindow.fromMs &&
    observation.atMs <= goal.comparisonWindow.toMs
  );
}

function shown(value: number): string {
  return String(Number(value.toFixed(6)));
}

function waiting(
  goal: Goal,
  nowMs: number,
  historicalReplayed: number,
  windowEnded: boolean,
): Verdict {
  const afterDue = nowMs >= goal.dueDateMs;
  const historical =
    historicalReplayed > 0
      ? " with only a historical replay, which does not settle a live obligation"
      : "";
  const reason = !windowEnded
    ? afterDue
      ? "the due date passed before the comparison window ended"
      : "the comparison window has not ended"
    : afterDue
      ? `the due date passed${historical}`
      : `no live observation inside the comparison window before the due date${historical}`;
  return {
    status: afterDue ? "overdue" : "pending",
    reason,
    outcomeValue: null,
    liveObservations: 0,
    historicalReplayed,
    admission: { comparable: false, problems: [] },
  };
}

type VerdictBase = Omit<Verdict, "status" | "reason" | "outcomeValue">;

function comparedVerdict(
  goal: Goal,
  base: VerdictBase,
  live: readonly Observation[],
): Verdict {
  const outcomeValue =
    live.reduce((total, observation) => total + observation.value, 0) /
    live.length;
  const baseline = goal.baseline.value;
  const unit = goal.baseline.unit;
  const movement =
    goal.direction === "increase"
      ? outcomeValue - baseline
      : baseline - outcomeValue;
  const tolerance = Math.abs(baseline) * goal.regressionTolerance;
  if (movement > 0)
    return {
      ...base,
      status: "improved",
      outcomeValue,
      reason: `outcome ${shown(outcomeValue)} ${unit} improved on baseline ${shown(baseline)} ${unit}`,
    };
  if (-movement > tolerance)
    return {
      ...base,
      status: "regressed",
      outcomeValue,
      reason: `outcome ${shown(outcomeValue)} ${unit} regressed beyond tolerance ${shown(tolerance)} ${unit} from baseline ${shown(baseline)} ${unit}`,
    };
  return {
    ...base,
    status: "inconclusive",
    outcomeValue,
    reason: `outcome ${shown(outcomeValue)} ${unit} stayed within tolerance of baseline ${shown(baseline)} ${unit}`,
  };
}

/** The outcome check's verdict for one goal at `nowMs`. */
export function verdictOf(
  goal: Goal,
  admission: Admission | undefined,
  observations: readonly Observation[],
  nowMs: number,
  limits?: AdmissionLimits,
): Verdict {
  const admissionCheck = checkAdmission(
    goal.baseline.window,
    goal.comparisonWindow,
    admission,
    limits,
  );
  const historicalReplayed = observations.filter(
    (observation) => observation.source === "historical-replay",
  ).length;
  const live = observations.filter(
    (observation) =>
      observation.source === "live" && inWindow(observation, goal),
  );
  const base: VerdictBase = {
    liveObservations: live.length,
    historicalReplayed,
    admission: admissionCheck,
  };
  if (nowMs < goal.comparisonWindow.toMs || live.length === 0)
    return {
      ...waiting(
        goal,
        nowMs,
        historicalReplayed,
        nowMs >= goal.comparisonWindow.toMs,
      ),
      ...base,
    };
  if (!admissionCheck.comparable)
    return {
      ...base,
      status: "inconclusive",
      outcomeValue: null,
      reason: `verdict prevented: ${admissionCheck.problems.join("; ")}`,
    };
  return comparedVerdict(goal, base, live);
}

/**
 * Reopen each closed finding that a live repeat observation names. The
 * repeat records the recurrence only: it triggers no fix of its own.
 */
export function reopenFindings(
  findings: readonly Finding[],
  observations: readonly Observation[],
): ReopenResult {
  const closed = new Set(
    findings
      .filter((finding) => finding.status === "closed")
      .map((finding) => finding.id),
  );
  const reopened: string[] = [];
  for (const observation of observations) {
    if (
      observation.source !== "live" ||
      observation.recurrence !== true ||
      observation.finding === undefined
    )
      continue;
    const id = observation.finding;
    if (closed.delete(id)) reopened.push(id);
  }
  return { reopened, fixesTriggered: 0 };
}
