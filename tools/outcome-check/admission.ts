/**
 * Comparable windows for an outcome check, worked through the
 * overlap-aware admission measures: merged-pull-request conflict share,
 * validation waits and completed work. A verdict compares a baseline
 * window with a follow-up window only when the windows do not overlap,
 * both windows report all three measures, each a possible value, under the
 * same completed-work denominator, and the window lengths, completed work,
 * conflict share and validation waits stay within tolerance, so a workload
 * change is not read as the change's outcome.
 *
 * A missing or changed denominator always prevents a verdict, as does an
 * overlap or a measure outside tolerance. The limits are the study's, not
 * a repository's, so a reader can tighten them for its own signal.
 */
export interface Window {
  fromMs: number;
  toMs: number;
}

export interface WindowMeasures {
  /** Share of merged pull requests that met a conflict, from 0 to 1; `null` when not recorded. */
  conflictShare: number | null;
  /** Median minutes a run waited for validation; `null` when not recorded. */
  validationWaitMinutes: number | null;
  /** Completed work in the window, the denominator; `null` or 0 when missing. */
  completedWork: number | null;
  /** What `completedWork` counts, which must match across both windows. */
  denominator: string | null;
}

export interface Admission {
  baseline: WindowMeasures;
  followUp: WindowMeasures;
}

export interface AdmissionLimits {
  /** Largest allowed absolute difference in conflict share. */
  conflictShare: number;
  /** Largest allowed relative difference in validation waits. */
  validationWait: number;
  /** Largest allowed relative difference in window length. */
  windowLength: number;
  /** Largest allowed relative difference in completed work. */
  completedWork: number;
}

export const CONFLICT_SHARE_TOLERANCE = 0.05;
export const VALIDATION_WAIT_TOLERANCE = 0.25;
export const WINDOW_LENGTH_TOLERANCE = 0.25;
export const COMPLETED_WORK_TOLERANCE = 0.25;

/** Absorbs floating-point error at the edge of a tolerance. */
const EPSILON = 1e-12;

export const DEFAULT_ADMISSION_LIMITS: AdmissionLimits = {
  conflictShare: CONFLICT_SHARE_TOLERANCE,
  validationWait: VALIDATION_WAIT_TOLERANCE,
  windowLength: WINDOW_LENGTH_TOLERANCE,
  completedWork: COMPLETED_WORK_TOLERANCE,
};

export interface AdmissionCheck {
  comparable: boolean;
  problems: string[];
}

/** Whether two windows share any instant. */
export function windowsOverlap(a: Window, b: Window): boolean {
  return a.fromMs < b.toMs && b.fromMs < a.toMs;
}

function missing(
  side: "baseline" | "follow-up",
  measures: WindowMeasures,
  problems: string[],
): void {
  if (measures.conflictShare === null)
    problems.push(`the ${side} window has no conflict share`);
  if (measures.validationWaitMinutes === null)
    problems.push(`the ${side} window has no validation waits`);
  if (
    measures.completedWork === null ||
    measures.completedWork <= 0 ||
    measures.denominator === null ||
    measures.denominator.trim() === ""
  )
    problems.push(`the ${side} window has no completed-work denominator`);
}

function impossible(
  side: "baseline" | "follow-up",
  measures: WindowMeasures,
  problems: string[],
): void {
  const share = measures.conflictShare;
  if (share !== null && (share < 0 || share > 1))
    problems.push(`the ${side} window's conflict share is not from 0 to 1`);
  const wait = measures.validationWaitMinutes;
  if (wait !== null && wait < 0)
    problems.push(`the ${side} window's validation waits are negative`);
  const work = measures.completedWork;
  if (work !== null && (work < 0 || !Number.isInteger(work)))
    problems.push(`the ${side} window's completed work is not a count`);
}

/** Whether `follow` differs from `base` by more than `limit` of `base`. */
function movedRelatively(base: number, follow: number, limit: number): boolean {
  if (base === 0) return follow !== 0;
  return Math.abs(follow - base) / Math.abs(base) > limit + EPSILON;
}

function shifted(
  limits: AdmissionLimits,
  baseline: WindowMeasures,
  followUp: WindowMeasures,
  problems: string[],
): void {
  const baseShare = baseline.conflictShare;
  const followShare = followUp.conflictShare;
  if (
    baseShare !== null &&
    followShare !== null &&
    Math.abs(followShare - baseShare) > limits.conflictShare + EPSILON
  )
    problems.push("the conflict share changed between windows");
  const baseWait = baseline.validationWaitMinutes;
  const followWait = followUp.validationWaitMinutes;
  if (
    baseWait !== null &&
    followWait !== null &&
    movedRelatively(baseWait, followWait, limits.validationWait)
  )
    problems.push("the validation waits changed between windows");
  const baseWork = baseline.completedWork;
  const followWork = followUp.completedWork;
  if (
    baseWork !== null &&
    followWork !== null &&
    movedRelatively(baseWork, followWork, limits.completedWork)
  )
    problems.push("the completed work changed between windows");
}

/**
 * Check whether the baseline and follow-up windows are comparable. A
 * missing or changed completed-work denominator is reported before a
 * shifted workload, and either prevents a verdict.
 */
export function checkAdmission(
  baselineWindow: Window,
  comparisonWindow: Window,
  admission: Admission | undefined,
  limits: AdmissionLimits = DEFAULT_ADMISSION_LIMITS,
): AdmissionCheck {
  const problems: string[] = [];
  if (windowsOverlap(baselineWindow, comparisonWindow))
    problems.push("the baseline and comparison windows overlap");
  if (
    movedRelatively(
      baselineWindow.toMs - baselineWindow.fromMs,
      comparisonWindow.toMs - comparisonWindow.fromMs,
      limits.windowLength,
    )
  )
    problems.push("the window lengths are not comparable");
  if (admission === undefined) {
    problems.push("the admission windows are missing");
    return { comparable: false, problems };
  }
  missing("baseline", admission.baseline, problems);
  missing("follow-up", admission.followUp, problems);
  impossible("baseline", admission.baseline, problems);
  impossible("follow-up", admission.followUp, problems);
  const baseDenominator = admission.baseline.denominator?.trim() ?? "";
  const followDenominator = admission.followUp.denominator?.trim() ?? "";
  if (
    baseDenominator !== "" &&
    followDenominator !== "" &&
    baseDenominator !== followDenominator
  )
    problems.push("the completed-work denominator changed between windows");
  shifted(limits, admission.baseline, admission.followUp, problems);
  return { comparable: problems.length === 0, problems };
}
