/** Hidden cards that can still take an answer on this station. */
import type { LineAnsweredHold } from "./dashboard-contract.ts";
import type { Action } from "./types.ts";

export type HiddenBy = NonNullable<LineAnsweredHold["heldBy"]>;

export interface HiddenAction {
  action: Action;
  heldBy: HiddenBy;
}
