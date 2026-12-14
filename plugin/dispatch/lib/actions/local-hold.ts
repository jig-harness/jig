/** The checks a launch makes on this host alone, before any tracker read. */
import { refreshWalls } from "../accounts.ts";
import { holdsBefore } from "../load.ts";
import type { Action, LaunchOutcome } from "../types.ts";
import { currentMs } from "../../../shared/time.ts";
import { admission } from "./admission.ts";
import { accountPassDeadlineSec } from "./launch-deadline.ts";
import { type ApplyState, waits } from "./launch.ts";
import { loadKindOf } from "./load-kind.ts";
import { allowListOf } from "./provider-check.ts";
import { isRepairAction } from "../repair-routing.ts";

/**
 * Why a launch waits on what this host can tell without asking anyone: no
 * account with a free slot for it, or a host load that holds it under
 * enforcement. Asked before a launch's fresh tracker reads, so a launch
 * these would hold spends none; it reserves nothing, and `admitAccount`
 * still judges a launch that passes. `null` when neither holds it.
 */
export function localHold(
  state: ApplyState,
  repo: string,
  action: Action,
  pickupDeadlineSec = 0,
): LaunchOutcome | null {
  refreshWalls(
    state.table,
    state.records,
    currentMs(),
    state.root,
    state.machine.wallBackoffMs,
  );
  const admitted = admission(
    state,
    action,
    new Set(),
    pickupDeadlineSec,
    undefined,
    // Where a repair re-drive may run depends on the repository's allow list.
    isRepairAction(action) ? allowListOf(state, repo) : undefined,
  );
  if ("waits" in admitted) return waits(action, admitted.waits);
  if (state.load === undefined) return null;
  const kind = loadKindOf(action);
  const held = holdsBefore(
    state.load,
    kind,
    repo,
    action.target,
    pickupDeadlineSec * 1000,
    // A drive pass runs under its account's own deadline, so the validation
    // forecast must use that window, not the tick's global one.
    kind === "drive"
      ? accountPassDeadlineSec(admitted.admitted.account, state) * 1000
      : undefined,
  );
  return held === null
    ? null
    : waits(action, held, admitted.admitted.account.name);
}
