import type { LoadKind } from "../dashboard-contract.ts";
import type { Action } from "../types.ts";

/** The kind of launch whose reservation an action counts. */
export function loadKindOf(action: Action): LoadKind {
  if (action.stage === "steward") return "steward";
  if (
    action.stage === "pickup" ||
    action.stage === "followup" ||
    action.stage === "epic-accept"
  )
    return action.stage;
  return "drive";
}
