/**
 * The outcome check's verdict. The one live observation inside the
 * comparison window is the signal's value for the whole window, aggregated
 * by the signal's own rule; a repeat observation is not a window value, and
 * more than one window value prevents a verdict. Nothing observed after the
 * moment asked about is read. The value is compared with the baseline once
 * the window has ended: movement in the expected direction beyond the
 * tolerance is improved, movement the wrong way beyond the tolerance is
 * regressed, and anything within tolerance is inconclusive.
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
  /** The comparison window's live value; `null` without exactly one. */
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

export interface Comparison {
  status: "improved" | "regressed" | "inconclusive";
  reason: string;
}

/** Absorbs floating-point representation error at the edge of a non-zero tolerance. */
const EPSILON = 1e-12;

/**
 * One outcome value against the goal's baseline: movement in the expected
 * direction beyond the tolerance is improved, movement the wrong way beyond
 * the tolerance is regressed, and anything within tolerance of the baseline
 * is inconclusive. The same rule serves every reader of a recheck's
 * measurement.
 */
export function compareOutcome(
  goal: Pick<Goal, "baseline" | "direction" | "regressionTolerance">,
  outcomeValue: number,
): Comparison {
  const baseline = goal.baseline.value;
  const unit = goal.baseline.unit;
  const movement =
    goal.direction === "increase"
      ? outcomeValue - baseline
      : baseline - outcomeValue;
  const tolerance = Math.abs(baseline) * goal.regressionTolerance;
  const edge =
    tolerance > 0
      ? tolerance +
        Math.max(Math.abs(baseline), Math.abs(outcomeValue)) * EPSILON
      : 0;
  if (movement > edge)
    return {
      status: "improved",
      reason: `outcome ${shown(outcomeValue)} ${unit} improved on baseline ${shown(baseline)} ${unit} beyond tolerance ${shown(tolerance)} ${unit}`,
    };
  if (-movement > edge)
    return {
      status: "regressed",
      reason: `outcome ${shown(outcomeValue)} ${unit} regressed beyond tolerance ${shown(tolerance)} ${unit} from baseline ${shown(baseline)} ${unit}`,
    };
  return {
    status: "inconclusive",
    reason: `outcome ${shown(outcomeValue)} ${unit} stayed within tolerance of baseline ${shown(baseline)} ${unit}`,
  };
}

type VerdictBase = Omit<Verdict, "status" | "reason" | "outcomeValue">;

function comparedVerdict(
  goal: Goal,
  base: VerdictBase,
  live: readonly Observation[],
): Verdict {
  const [only, ...others] = live;
  if (only === undefined || others.length > 0)
    return {
      ...base,
      status: "inconclusive",
      outcomeValue: null,
      reason: `verdict prevented: ${live.length} live values inside the comparison window; record one value aggregated over the window`,
    };
  const compared = compareOutcome(goal, only.value);
  return {
    ...base,
    status: compared.status,
    outcomeValue: only.value,
    reason: compared.reason,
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
  const seen = observations.filter((observation) => observation.atMs <= nowMs);
  const historicalReplayed = seen.filter(
    (observation) => observation.source === "historical-replay",
  ).length;
  const live = seen.filter(
    (observation) =>
      observation.source === "live" &&
      observation.recurrence !== true &&
      inWindow(observation, goal),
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
 * Reopen each closed finding that a live repeat observation, made by
 * `nowMs`, names. The
 * repeat records the recurrence only: it triggers no fix of its own.
 */
export function reopenFindings(
  findings: readonly Finding[],
  observations: readonly Observation[],
  nowMs: number,
): ReopenResult {
  const closed = new Set(
    findings
      .filter((finding) => finding.status === "closed")
      .map((finding) => finding.id),
  );
  const reopened: string[] = [];
  for (const observation of observations) {
    if (
      observation.atMs > nowMs ||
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
