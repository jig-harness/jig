/**
 * The conflict-skip handoff of a drive on an account that escalates repairs.
 *
 * When such an account takes a drive and a non-escalating account could take
 * the pull request's conflict re-drive (`repair-routing.ts`), the drive's own
 * conflict phase would burn the slower account's budget on a merge. The
 * launch record says so (`escalateConflicts`), the wrapper passes
 * `--escalate-conflicts`, and the drive stops with `PR_CONFLICTING` (9)
 * instead; the dispatcher's next tick re-drives the conflict on a
 * non-escalating account.
 *
 * The handoff applies only while that re-drive can follow. The drive keeps
 * its conflict phase when:
 *
 * - it is itself a conflict re-drive, by its own cause or, for a takeover,
 *   the cause of the record it replaces: it fell back to this account
 *   because no other could take it, and stopping again would loop;
 * - the non-escalating seat is one this launch's admission set aside (a
 *   preflight hold or a failed identity check), or one that stays closed
 *   until a person clears it (`repair-routing.ts`);
 * - the repository allows no conflict re-drive (`dispatch.redrive.conflict`,
 *   capped by the host's `redrive_max`), or this host and the others already spent that
 *   allowance at the pull request's head (a claim that cannot be read keeps the phase), so the stop would go to a person;
 * - the drive runs without its ledger (`DRIVE_PR_LEDGER=off`): the tick reads
 *   a drive's stop from its ledger, so a stop with none is never re-driven.
 */
import { escalatesRepairs } from "../../../shared/machine-file/escalation.ts";
import type { Slots } from "../accounts.ts";
import { isDrive } from "../launch-kind.ts";
import { type ReadRecord, redrivenChanges } from "../launches.ts";
import { DEFAULT_REDRIVES } from "../redrive-config.ts";
import { redroveAtHead } from "../conflict-head.ts";
import { hasNonEscalatingSeat } from "../repair-routing.ts";
import type { Action } from "../types.ts";
import { foreignRedrivesAt } from "../redrive-allowance.ts";
import { redriveOf } from "./admission.ts";
import { spentNoRedrive } from "./drive-hold.ts";
import { allowListOf } from "./provider-check.ts";
import type { ApplyState } from "./launch.ts";

/** What the launch adds to the handoff's check beyond the tick's state. */
export interface HandoffScope {
  /** The pull request's head commit the drive starts at. */
  head: string;
  /** The accounts this launch's admission set aside. */
  excluded?: ReadonlySet<string>;
  /** The environment the drive inherits; the process's own when absent. */
  env?: Record<string, string | undefined>;
}

/** Whether the drive this host starts writes no ledger; the drive inherits the dispatcher's environment, where it reads the same switch. */
function ledgerOff(env: Record<string, string | undefined>): boolean {
  return (env.DRIVE_PR_LEDGER ?? "") === "off";
}

/** How many conflict re-drives this host already made for the pull request at `head`, against any base; a launch the forge's limit stopped, or one parked before its stage, spent none. */
function conflictRedrivesAt(
  records: readonly ReadRecord[],
  repo: string,
  pr: number,
  head: string,
): number {
  return records.filter((r) => {
    const redrive = r.record.redrive;
    return (
      isDrive(r.record) &&
      r.record.repo === repo &&
      r.record.pr === pr &&
      redrive != null &&
      redroveAtHead(
        redrivenChanges(redrive),
        redrive.conflictStop === true,
        head,
      ) &&
      !spentNoRedrive(r)
    );
  }).length;
}

/** Whether a conflict stop of this pull request could still be re-driven automatically. */
function conflictRedriveLeft(
  state: Pick<ApplyState, "records" | "conflictRedrives" | "conflictClaims">,
  repo: string,
  action: Pick<Action, "target">,
  head: string,
): boolean {
  const allowed = state.conflictRedrives?.get(repo) ?? DEFAULT_REDRIVES;
  if (allowed <= 0) return false;
  const pr = Number(action.target.replace("PR #", ""));
  // A target that names no pull request cannot be counted: the drive keeps its conflict phase.
  if (!Number.isSafeInteger(pr)) return false;
  const shared = state.conflictClaims?.get(repo);
  // Another host's claims that did not read leave its re-drives uncounted: the drive keeps its conflict phase.
  const theirs =
    shared === undefined
      ? 0
      : foreignRedrivesAt(shared.claims.get(pr), shared.host, head);
  if (theirs === null) return false;
  return conflictRedrivesAt(state.records, repo, pr, head) + theirs < allowed;
}

/** The record field that skips the drive's conflict resolution, or none. */
export function conflictHandoff(
  state: Pick<
    ApplyState,
    | "table"
    | "passDeadlineSec"
    | "codexOptIn"
    | "allowedProviders"
    | "records"
    | "conflictRedrives"
    | "conflictClaims"
  >,
  repo: string,
  action: Pick<Action, "redrive" | "takeover" | "target">,
  slots: Slots,
  scope: HandoffScope,
): { escalateConflicts?: true } {
  return redriveOf(state, action)?.conflictStop !== true &&
    escalatesRepairs(slots.account) &&
    !ledgerOff(scope.env ?? process.env) &&
    hasNonEscalatingSeat(
      state.table,
      {
        kind: "pass",
        deadlineSec: state.passDeadlineSec,
        codex: state.codexOptIn,
        allowed: allowListOf(state, repo),
      },
      scope.excluded,
    ) &&
    conflictRedriveLeft(state, repo, action, scope.head)
    ? { escalateConflicts: true }
    : {};
}
