import { currentMs } from "../../../shared/time.ts";
import type { MachineAccount, MachineConfig } from "../machine-config.ts";
import { tickDeadlineMs } from "../machine-config.ts";
import type { ApplyState } from "./launch.ts";

/** The installed launcher's deadline, or this machine's configured tick deadline. */
export function enforcedDeadlineMs(
  machine: MachineConfig,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const installed = env.JIG_LAUNCHER_DEADLINE_SEC ?? "";
  return /^[1-9][0-9]*$/.test(installed)
    ? Number(installed) * 1000
    : tickDeadlineMs(machine);
}

/** The deadline (seconds) a drive or follow-up pass billed to `account` runs under: its own `pass_timeout`, else the tick's pass deadline. */
export function accountPassDeadlineSec(
  account: Pick<MachineAccount, "passTimeoutSec">,
  state: Pick<ApplyState, "passDeadlineSec">,
): number {
  return account.passTimeoutSec ?? state.passDeadlineSec;
}

/** The kill grace a timed-out child may take beyond its timeout before it settles. */
export const KILL_GRACE_MS = 2000;

/** The longest `calls` runtime calls of `timeoutMs` each take to settle: a call rounds up to whole seconds and may spend its kill grace. */
export function settleMs(timeoutMs: number, calls = 1): number {
  return calls * (Math.ceil(timeoutMs / 1000) * 1000 + KILL_GRACE_MS);
}

/** What the tick has left of its launcher's deadline, less the time its receipt needs; `null` for a tick that keeps no start. */
export function timeLeftMs(
  state: Pick<ApplyState, "startedAt" | "machine">,
): number | null {
  if (state.startedAt === undefined) return null;
  const allowed =
    enforcedDeadlineMs(state.machine) - state.machine.runtimeTimeoutMs;
  return allowed - (currentMs() - state.startedAt);
}

/** The runtime calls one launch makes after its timeout: the mark, the terminal, the run tab and the agent read-back. */
const LAUNCH_CALLS = 4;

/** The runtime-timeout calls a launch needs before it: the repository lookup and the identity check after the open, beside its admission's identity checks. The open itself runs on the workspace timeout. */
const PREPARATION_CALLS = 2;

/** The identity checks admission may make: one per account, since each failed check moves on to the next. */
function admissionChecks(state: Pick<ApplyState, "machine">): number {
  return Math.max(1, state.machine.accounts.length);
}

/** What the tick has left for reads that still leaves a runtime launch its preparation and its room; `null` for a tick that keeps no start. `checksAhead`: the identity checks admission may still make, 0 for a read of an admitted launch. */
export function readRoomMs(
  state: Pick<ApplyState, "startedAt" | "machine">,
  checksAhead = admissionChecks(state),
): number | null {
  const left = timeLeftMs(state);
  return left === null
    ? null
    : left -
        settleMs(
          state.machine.runtimeTimeoutMs,
          checksAhead + PREPARATION_CALLS + LAUNCH_CALLS,
        ) -
        settleMs(state.machine.workspaceTimeoutMs);
}

/**
 * Why the tick cannot settle a runtime launch now; `null` when it can. The
 * launch is admitted on its settlement bound, not its timeout, and the
 * receipt's reserve is already out of the time left.
 */
export function launchRoom(state: ApplyState): string | null {
  const left = timeLeftMs(state);
  return left !== null &&
    left < settleMs(state.machine.runtimeTimeoutMs, LAUNCH_CALLS)
    ? "the tick deadline has no room for the launch and its receipt; a later tick retries this one"
    : null;
}

/**
 * Why the tick has no time left to start another launch: the runtime calls
 * of a tick are not bounded by a count, so the deadline its launcher enforces
 * is also checked, less the time its receipt needs. The deadline covers the
 * tick's planning as well, so it is the launcher's, not the smaller budget of
 * its launches. `null` while time remains.
 */
export function outOfTime(state: ApplyState): string | null {
  const left = timeLeftMs(state);
  if (left === null || left > 0) return null;
  const allowed =
    enforcedDeadlineMs(state.machine) - state.machine.runtimeTimeoutMs;
  return `this tick has used the ${Math.ceil(allowed / 1000)}s its timer allows; a later tick starts this one`;
}
