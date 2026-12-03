import type { ReadRecord } from "./launches.ts";

/**
 * Why a launch's wrapper refused it before its stage started
 * (`LaunchExit.wrapperRefused`): its account parked on a spent usage window
 * (`rate-limited`), its credential refused (`unauthorized`) or not resolved
 * in time (`unreachable`), or the account no longer the one admitted
 * (`changed`).
 */
export type WrapperRefusal =
  | "rate-limited"
  | "unauthorized"
  | "unreachable"
  | "changed";

/**
 * Whether the launch's wrapper refused it before its stage started
 * (`LaunchExit.wrapperRefused`), for any reason: no stage ran, so its exit
 * code is the wrapper's and is never read as a drive's exit or its usage
 * error, and it wrote no closing report.
 */
export function refusedBeforeStage(r: ReadRecord): boolean {
  return r.state.kind === "ended" && r.state.exit.wrapperRefused !== undefined;
}

/** The wrapper refusals that park or hold the account (`rate-limited`, `unauthorized`): the account's wall answers them, so they spend no attempt. */
const PARKING: ReadonlySet<WrapperRefusal> = new Set([
  "rate-limited",
  "unauthorized",
]);

/**
 * Whether the wrapper refused the launch before its stage because the
 * account is parked or held: the work is launched again once the account
 * admits it. A refusal that holds nothing (`unreachable`, `changed`) is not
 * one, and counts as an attempt, so a refusal that repeats every tick is
 * bounded by the drive's attempt limits.
 */
export function parkedBeforeStage(r: ReadRecord): boolean {
  const why =
    r.state.kind === "ended" ? r.state.exit.wrapperRefused : undefined;
  return why !== undefined && PARKING.has(why);
}

/** Whether a launch never ran and spent nothing: cancelled before execution, or refused by its wrapper because its account is parked or held. A drive's history passes over it. */
export function neverRan(r: ReadRecord): boolean {
  return cancelledBeforeExecution(r) || parkedBeforeStage(r);
}

/** Cancellation is proof only without a wrapper identity, exit or uncertain runtime receipt. */
export function cancelledBeforeExecution(r: ReadRecord): boolean {
  return (
    r.record.cancelledAt !== undefined &&
    r.state.kind === "died" &&
    r.state.process.pid === 0 &&
    r.record.attempts.every((a) => a.outcome === "failed")
  );
}
