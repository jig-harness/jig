/** Preserve an indeterminate driver stop in the same channels as probe stops. */
import { ExitError } from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  ciHoldTimeoutSeconds,
  type RunResult,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import {
  READY_FAILURE_CI_HOLD,
  recordProbeStop,
  type ProbeFailure,
} from "../status/probe-stop.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { driverRuntime } from "./runtime.ts";

type DriverFailure = Extract<ProbeFailure, "read" | "tool">;
const DRIVER_FAILURE = "DRIVER_FAILURE";

/**
 * Record a final-CI stop. `retrySafe` is passed only by a step that knows
 * its own failure left the forge unambiguous — it mutated nothing there,
 * or its mutation is one a re-drive reconciles by its own reads — and is
 * the classification the closing report carries as `retry_safe`, which
 * the dispatcher's bounded re-drive requires. A step that cannot vouch
 * for that (an ambiguous CI-hold label release above all) passes nothing
 * and the stop stays a person's.
 */
export function stopFinalCi(
  step: string,
  detail: string,
  failure?: DriverFailure,
  retrySafe?: boolean,
): number {
  return recordFailure(
    "FINAL_CI_FAILURE",
    `${step}: ${detail}`,
    failure,
    retrySafe,
  );
}

/**
 * The stop of a Ready-mark error's guarded CI-hold release. Never
 * retry-safe: the label removal may have half-happened, and only a person
 * can read which state the forge is in.
 */
export function stopReadyFailureCiHold(reason: string): void {
  recordFailure(READY_FAILURE_CI_HOLD, reason, "tool");
}

/** Return the boundary's exit code and record an exception once. */
export function driverExceptionExit(error: unknown): number {
  if (error instanceof ExitError) return error.code;
  return driverRuntime.stopProbe?.state === DRIVER_FAILURE
    ? driverRuntime.stopProbe.code
    : recordDriverException(error);
}

/**
 * An uncaught driver error is never retry-safe: the exception escaped from
 * the middle of whatever the driver was doing, so its stop cannot vouch
 * for the forge's state, and a person reads the message.
 */
function recordDriverException(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`drive.ts: uncaught driver error: ${message || "no message"}`);
  return recordFailure(
    DRIVER_FAILURE,
    `uncaught driver error: ${message || "no message"}`,
    "tool",
  );
}

/** Settle an unexpected failure while the driver still holds its ownership. */
export async function settleOwnedDrive(
  settlement: { done(code: number): Promise<number> },
  drive: () => Promise<number>,
): Promise<number> {
  let code: number;
  try {
    code = await drive();
  } catch (error) {
    if (!(error instanceof ExitError))
      await settlement.done(recordDriverException(error));
    // A step deep in the drive that met the forge's spent limit has recorded
    // its reset: the stop is settled like one the drive returned.
    else if (error.code === DRIVE_EXIT.FORGE_RATE_LIMITED)
      return await settlement.done(error.code);
    throw error;
  }
  return await settlement.done(code);
}

function recordFailure(
  state: string,
  reason: string,
  failure: DriverFailure | undefined,
  retrySafe?: boolean,
): number {
  const code = DRIVE_EXIT.INDETERMINATE;
  driverRuntime.stopProbe = recordProbeStop(code, {
    state,
    reason,
    failure,
    retrySafe: retrySafe === true ? true : undefined,
  });
  return code;
}

/** Reproduce the child's captured stderr through the driver's durable log. */
export function logChildStderr(result: RunResult): void {
  const stderr = result.stderr.trimEnd() || result.stderrTail.trimEnd();
  if (stderr.trim() !== "") console.error(stderr);
}

/** A child that produced no useful stderr still names how it stopped. */
export function childFailureDetail(result: RunResult): string {
  const outcome = result.spawnFailed
    ? "could not start"
    : result.timedOut
      ? "timed out"
      : result.bufferExceeded
        ? "exceeded the output limit"
        : `exit ${result.code}`;
  const message = result.stderrTail.trim() || result.stderr.trim();
  return message === "" ? outcome : `${outcome}: ${message}`;
}

/**
 * Why a CI-hold release failed when it printed nothing: what ended it, the
 * step it was, and the command that shows its own error.
 */
export function silentReleaseCause(
  release: RunResult,
  pr: string,
  head: string,
): string {
  const ended = release.spawnFailed
    ? "could not be started"
    : release.timedOut
      ? `did not finish within its ${ciHoldTimeoutSeconds()}s deadline and was stopped`
      : "printed no error: a process stopped from outside (a signal) ends this way, as does one that exits before it can report";
  return `ci-hold.ts release ${ended}. The step that failed is removing the CI hold label from PR #${pr} at head ${head}. Run the release by hand ('ci-hold.ts release ${pr} --expect-head ${head}', which removes the label as this step would) to see its error, check whether something outside the drive stopped it, then re-arm.`;
}
