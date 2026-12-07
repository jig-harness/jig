/** The red-base pause's effect on a pickup that ended before claiming work. */
import { expeditedPickup, gateFailure } from "./red-base.ts";
import type { PickupInput, PickupPlan } from "./plan-pickups.ts";
import type { WantedItem } from "./types.ts";

/** Whether the item already failed more than once on this base. */
function failedAtBase(input: PickupInput, key: string, base: string): boolean {
  return (
    input.launches.filter(
      (row) =>
        row.record.item === key &&
        row.state.kind === "ended" &&
        gateFailure(row)?.base === base,
    ).length > 1
  );
}

/** The pause's disposition for a stopped pickup that contributed to it. */
export function redBaseStopped(
  plan: PickupPlan,
  input: PickupInput,
  item: WantedItem,
  base: string,
): string | "fresh" | null {
  if (plan.redBase !== undefined)
    return expeditedPickup(input.section, item.queueIssue?.priority)
      ? failedAtBase(input, item.key, base)
        ? null
        : "fresh"
      : plan.redBase;
  return failedAtBase(input, item.key, base) ? null : "fresh";
}
