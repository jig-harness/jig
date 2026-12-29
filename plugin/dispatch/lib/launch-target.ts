/** What a launch acts on, as the plan names it: the item, else `PR #<n>`. */
import type { LaunchRecord } from "./launches.ts";

export function targetOf(
  record: Pick<LaunchRecord, "item" | "pr"> &
    Partial<Pick<LaunchRecord, "action">>,
): string {
  if (record.action === "steward") return "the steward";
  return record.item ?? `PR #${String(record.pr)}`;
}
