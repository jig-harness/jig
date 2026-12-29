/** Hidden cards that can still take an answer on this station. */
import type { Address } from "../../shared/address.ts";
import type {
  LineAnsweredHold,
  LineNeed,
  LineSnapshot,
} from "./dashboard-contract.ts";
import type { Action } from "./types.ts";

export type HiddenBy = NonNullable<LineAnsweredHold["heldBy"]>;

export interface HiddenAction {
  action: Action;
  heldBy: HiddenBy;
}

export interface HiddenCard {
  need: LineNeed;
  heldBy: HiddenBy;
}

export function targetForStation(address: Address): string {
  return address.station === "pickup" ? address.key : `PR #${address.key}`;
}

export function hiddenCardsFor(
  line: LineSnapshot | null,
  address: Address,
): HiddenCard[] {
  return (line?.answeredHolds ?? []).flatMap((hold) => {
    const { need, heldBy } = hold;
    if (
      need === undefined ||
      heldBy === undefined ||
      hold.repo !== address.repo ||
      need.repo !== hold.repo ||
      need.target !== hold.target ||
      hold.target !== targetForStation(address)
    )
      return [];
    const decisions = need.decisions.filter(
      (decision) => decision.answer?.station === address.station,
    );
    return decisions.length === 0
      ? []
      : [{ need: { ...need, decisions }, heldBy }];
  });
}

export function describeHold(heldBy: HiddenBy): string {
  const { author, at, note } = heldBy;
  return `${author} hid this card at ${at}${note === undefined ? "" : ` (note: ${note})`}`;
}
