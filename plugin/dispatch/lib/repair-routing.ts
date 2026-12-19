/**
 * Where a repair re-drive may run, in a fleet that mixes accounts that
 * escalate repairs with accounts that do not (`accounts[].escalate_repairs`,
 * `account-escalation.ts`).
 *
 * A repair re-drive is a `rearm`-stage launch for a conflict stop or a spent
 * CI-repair budget. While some account that does not escalate repairs could
 * take it (it serves `rearm`, the repository's allow list and the host's
 * opt-in admit it, its weight is positive, its `max_per_account` is above
 * 0 and no stage cap holds `rearm` at 0, no preflight or identity check set it aside, and no wall it ended on
 * went unrecorded, which keeps it closed until a person clears it), the
 * accounts that do
 * escalate are passed over, and the re-drive waits for a non-escalating
 * account's slot when all of them are full, walled or capped. With none that
 * could, it falls back to an escalating account, so the pull request never
 * strands.
 */
import {
  escalatesRepairs,
  isRepairRedrive,
} from "../../shared/machine-file/escalation.ts";
import { serves } from "../../shared/machine-file/stages.ts";
import {
  accountRefusal,
  dispatchCap,
  type LaunchKind,
  type Slots,
} from "./accounts.ts";
import type { Action } from "./types.ts";

/** Whether `action` is a repair re-drive: a `rearm` for a conflict stop or a spent CI-repair budget. */
export function isRepairAction(
  action: Pick<Action, "stage" | "redrive">,
): boolean {
  return action.stage === "rearm" && isRepairRedrive(action.redrive);
}

/**
 * Whether some account that does not escalate repairs could take a `rearm`
 * launch as far as its configuration goes, whatever its slots hold now. An
 * account whose wall went unrecorded is not one: it reopens only when a
 * person clears its launch record, so a repair waiting for it could wait
 * forever.
 */
export function hasNonEscalatingSeat(
  table: readonly Slots[],
  launch: LaunchKind,
  excluded: ReadonlySet<string> = new Set(),
): boolean {
  const rearm: LaunchKind = { ...launch, stage: "rearm" };
  return table.some(
    (slots) =>
      !excluded.has(slots.account.name) &&
      !slots.wallUnrecorded &&
      !escalatesRepairs(slots.account) &&
      serves(slots.account, "rearm") &&
      accountRefusal(slots.account, rearm) === null &&
      hasRearmCapacity(slots),
  );
}

/** Whether the account's weight, dispatch ceiling and stage cap leave room for a `rearm` launch. */
function hasRearmCapacity(slots: Slots): boolean {
  return (
    (slots.weight.configured ?? 0) > 0 &&
    dispatchCap(slots.account) > 0 &&
    slots.account.stageCaps?.rearm !== 0
  );
}

/** What a repair re-drive adds to its launch: the pass over escalating accounts, while a non-escalating one could take it. */
export function repairScope(
  table: readonly Slots[],
  action: Pick<Action, "stage" | "redrive">,
  launch: LaunchKind,
  excluded: ReadonlySet<string> = new Set(),
): { passOverEscalating?: true } {
  return isRepairAction(action) && hasNonEscalatingSeat(table, launch, excluded)
    ? { passOverEscalating: true }
    : {};
}

/** A wait that says the repair re-drive is held for a non-escalating account, when that is why it waits. */
export function escalationWait(
  waits: string,
  scope: { passOverEscalating?: true },
): string {
  return scope.passOverEscalating === true
    ? `a repair re-drive waits for an account that does not escalate repairs (escalate_repairs: false), passing over the accounts that do: ${waits}`
    : waits;
}
