/**
 * The conflict-skip handoff of a drive on an account that escalates repairs.
 *
 * When such an account takes a drive and a non-escalating account could take
 * the pull request's conflict re-drive (`repair-routing.ts`), the drive's own
 * conflict phase would burn the slower account's budget on a merge. The
 * launch record says so (`escalateConflicts`), the wrapper passes
 * `--escalate-conflicts`, and the drive stops with `PR_CONFLICTING` (9)
 * instead; the dispatcher's next tick re-drives the conflict on a
 * non-escalating account. A drive that is itself a conflict re-drive keeps
 * its conflict phase: it fell back to this account because no other could
 * take it, and stopping again would loop.
 */
import { escalatesRepairs } from "../account-escalation.ts";
import type { Slots } from "../accounts.ts";
import { hasNonEscalatingSeat } from "../repair-routing.ts";
import type { Action } from "../types.ts";
import { allowListOf } from "./provider-check.ts";
import type { ApplyState } from "./launch.ts";

/** The record field that skips the drive's conflict resolution, or none. */
export function conflictHandoff(
  state: Pick<
    ApplyState,
    "table" | "passDeadlineSec" | "codexOptIn" | "allowedProviders"
  >,
  repo: string,
  action: Pick<Action, "redrive">,
  slots: Slots,
): { escalateConflicts?: true } {
  return action.redrive?.conflictStop !== true &&
    escalatesRepairs(slots.account) &&
    hasNonEscalatingSeat(state.table, {
      kind: "pass",
      deadlineSec: state.passDeadlineSec,
      codex: state.codexOptIn,
      allowed: allowListOf(state, repo),
    })
    ? { escalateConflicts: true }
    : {};
}
