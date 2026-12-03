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
 * (`LaunchExit.wrapperRefused`): no stage ran, so its exit code is the
 * wrapper's and says nothing of the drive or the session. The account's park
 * or hold answers it; the work is launched again once the account admits it.
 */
export function refusedBeforeStage(r: ReadRecord): boolean {
  return r.state.kind === "ended" && r.state.exit.wrapperRefused !== undefined;
}

/** Whether a launch never ran its stage: cancelled before execution, or refused by its wrapper before the stage. A drive's history passes over it. */
export function neverRan(r: ReadRecord): boolean {
  return cancelledBeforeExecution(r) || refusedBeforeStage(r);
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
