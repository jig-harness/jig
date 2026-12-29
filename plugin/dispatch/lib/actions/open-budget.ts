/** A tick's allowance of workspace opens: `opens_per_tick`, one kept for notifications, and the follow-ups' own lane. */
import { currentMs } from "../../../shared/time.ts";
import { OPENS_PER_TICK } from "../machine-config.ts";
import type { LaneWait } from "../types.ts";
import { laneBudgetWait } from "./followup-lane.ts";
import type { ApplyState } from "./launch.ts";
import { enforcedDeadlineMs, KILL_GRACE_MS } from "./launch-deadline.ts";

/** Total and launch-specific allowances count notices once. */
function openAllowance(state: ApplyState) {
  const done = state.opened ?? 0;
  const keeps =
    state.runtime.name !== "process" &&
    state.machine.repositories.some((r) => r.stages.includes("notify"));
  const budget = state.machine.opensPerTick ?? OPENS_PER_TICK;
  return {
    done,
    keeps,
    budget,
    cap: keeps ? budget - 1 : budget,
    launches: done - (state.noticesOpened ?? 0),
  };
}

/** Why the next workspace open would exhaust this tick's allowance. */
function openBudgetWait(state: ApplyState, notice: boolean): string | null {
  const { done, keeps, budget, cap, launches } = openAllowance(state);
  if (done < budget && (notice || launches < cap)) return null;
  const reservation =
    notice || !keeps ? "" : " for launches (one is kept for notifications)";
  return `this tick has opened the ${notice ? budget : cap} workspaces its per-tick budget covers${reservation}; a later tick opens this one`;
}

/** Why the tick deadline has no room for another open; `null` while it has. */
export function openRoomWait(state: ApplyState): string | null {
  if (state.startedAt === undefined) return null;
  const left =
    enforcedDeadlineMs(state.machine) - (currentMs() - state.startedAt);
  const needed =
    state.machine.workspaceTimeoutMs +
    2 * state.machine.runtimeTimeoutMs +
    2 * KILL_GRACE_MS;
  return left < needed
    ? "the tick deadline has no room for the repository lookup, another workspace_timeout and its receipt; a later tick opens this one"
    : null;
}

/** Count one open against its allowance (the follow-ups' lane's, else the launches' or the notices'); why it waits when that allowance is spent. */
export function takeOpen(
  state: ApplyState,
  notice: boolean,
  lane: boolean,
): { waits: string; waitsOn?: LaneWait } | null {
  if (lane) {
    const spent = laneBudgetWait(state);
    if (spent !== null) return { waits: spent, waitsOn: "lane-budget" };
    state.followupOpened = (state.followupOpened ?? 0) + 1;
    return null;
  }
  const waiting = openBudgetWait(state, notice);
  if (waiting !== null) return { waits: waiting };
  state.opened = (state.opened ?? 0) + 1;
  if (notice) state.noticesOpened = (state.noticesOpened ?? 0) + 1;
  return null;
}
