import type { StartPolicy } from "../../shared/priorities/start-policy.ts";

export function startPolicySummary(policy: StartPolicy): string {
  const { unallocated, sources } = policy;
  const filter =
    typeof unallocated === "string"
      ? unallocated
      : `limit (${JSON.stringify(unallocated)})`;
  return [
    `unallocated ${filter} from ${sources.unallocated}`,
    `hold bug-other ${policy.holdOtherBugs} from ${sources.holdOtherBugs}`,
    `objective bugs ${policy.objectiveBugs} from ${sources.objectiveBugs}`,
  ].join(", ");
}
