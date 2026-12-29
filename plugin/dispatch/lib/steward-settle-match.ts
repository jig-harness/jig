import type { ApplyState } from "./actions/launch.ts";
import { needFacts } from "./steward-backlog.ts";
import { recoverablePickupStop } from "./steward-recovery-failure.ts";
import type { StewardDigest, StewardRecord } from "./steward.ts";
import type { RepoObservation } from "./tick-observe.ts";
import type { Action } from "./types.ts";

type Settle = Extract<StewardRecord, { kind: "settle" }>;

/** Match the digest to the current stop, and verify an ended pickup's cause from its local launch. */
export function matchingSettlement(
  state: ApplyState,
  observation: RepoObservation,
  digest: StewardDigest,
  record: Settle,
): Action | undefined {
  const { repo, report } = observation.opened;
  return report.actions.find((action) => {
    if (
      action.stage !== "notify" ||
      action.target !== record.target ||
      !digest.backlog?.some(
        (member) =>
          member.kind === action.cause &&
          member.target === action.target &&
          member.facts === needFacts(action),
      )
    )
      return false;
    if (action.cause === "stalled") return true;
    if (action.cause !== "pickup-ended" || record.action !== "release")
      return false;
    return recoverablePickupStop(repo.slug, state.records, action);
  });
}
