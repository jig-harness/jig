/** Spend the conflict-repair budget before reporting a base-merge stop. */
import {
  conflictFixCommands,
  conflictRepairRounds,
  fixRemote,
  type RepairDispatch,
} from "./settings.ts";

import { driverRuntime } from "./runtime.ts";
import { rearmPass } from "./rearm.ts";
import { handleRepairProviderWall } from "./review-quota.ts";

import type { DriveRoundContext } from "./round-context.ts";

import { runRepairPass } from "./repair.ts";
import { announcePolicyBase } from "./policy-base.ts";

import {
  beforeConflictPass,
  type MergeSettlement,
  mergeOpen,
} from "./conflict-merge.ts";
import { waitOutPushHold } from "./push-hold.ts";
import { launchOf } from "../../../../../../../plugin/shared/launched-session.ts";
import {
  CONCLUDED_MAX,
  CLOSING_REPORT_SCHEMA,
} from "../../../../shared/closing-report.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import {
  ROUND_REPORT_SCHEMA,
  readRoundReport,
  writeRoundReport,
} from "../state/round-report.ts";
import { cutTo } from "./closing-report.ts";

export async function runConflictPhase(
  context: DriveRoundContext,
  status: Record<string, unknown>,
  reasonLine: string,
): Promise<number | "continue"> {
  // Deliberately NOT flattened into the generic propagation below. A
  // conflict is the one stop-state whose fix is a concrete git command
  // rather than a decision, and the whole failure this exists to end is
  // an operator being told "waiting for the reviewer" about a PR that
  // needs a merge. Name the fix.
  //
  // It is no longer terminal ON ARRIVAL, though. The earlier
  // reasoning here ("drive-status.ts only emits this state when the work
  // enumeration is EMPTY, so there is nothing for a triage pass to do
  // with it") conflated TRIAGE with the PASS. There is nothing to
  // triage, and there is plenty to do: merge the base, resolve, run the
  // round's validation plan, push — which `base-sync.ts`'s own exit-9
  // row already spells out for a pass to follow. The tell was the
  // asymmetry: a conflict that still HAS findings arrives as
  // ROUND_READY (the live reviewer is a poller and reviews conflicting
  // heads) and that same merge happens inside the round. Only the
  // no-work case was handed back, and only because no triage came with
  // it.
  //
  // So: spend the conflict-repair budget first, and fall through to the
  // original stop — message unchanged — once it is gone.
  //
  // Read the base name out of the STATUS REPORT drive-status.ts already
  // fetched, rather than a second, ungated `gh pr view` call. Two
  // problems with that second call: it carries no deadline of its own,
  // so a stalled connection could keep this script from ever emitting
  // the fix and exiting 9 — the one thing this branch exists to
  // guarantee; and a failed/timed-out read silently fell back to a
  // guessed default, handing an operator a concrete `git merge` command
  // for the WRONG branch on a release or stacked PR.
  // Reusing the report needs no network call at all, so there is
  // nothing left to fail.
  const base = String(
    (status.base as Record<string, unknown> | undefined)?.refName ?? "",
  );
  const conflictBudget = conflictRepairRounds();
  const escalated = context.escalateConflicts === true;
  if (escalated) console.error(escalatedConflictNote(context.pr));
  if (
    !escalated &&
    context.conflictRepairs < conflictBudget &&
    // An unreadable base name does NOT spend repair budget — the same
    // fail-closed rule the CI side applies to a verdict naming no
    // failing check. This branch exists precisely because guessing
    // `develop` handed an operator a concrete, wrong command on a
    // release or stacked PR; dispatching a pass with an empty base
    // would make the same guess one level further away, where the
    // operator cannot see it being made.
    base !== ""
  ) {
    const repairExit = await attemptConflictRepair(
      context,
      base,
      conflictBudget,
      reasonLine,
    );
    if (repairExit !== undefined) return repairExit;
  }
  console.error(
    `PR #${context.pr} conflicts with its base and has nothing left that the drive can work — stopping.`,
  );
  console.error(reasonLine);
  if ((await mergeOpen()) === true)
    console.error(
      "  This tree still holds an open merge (MERGE_HEAD): conclude it, or run git merge --abort, before the fix below.",
    );
  if (base !== "") {
    console.error(
      `  Fix: ${conflictFixCommands(base)}, resolve, run the gates, push.`,
    );
  } else {
    console.error(
      "  Fix: merge this PR’s base branch in, resolve, run the gates, push. (base branch name unavailable from the status report — check the PR directly rather than guessing one)",
    );
  }
  return 9;
}

/** The line that says the conflict-resolution pass is left to a conflict re-drive on another account (`--escalate-conflicts`). */
export function escalatedConflictNote(pr: string): string {
  return `PR #${pr} conflicts with its base: conflict resolution is escalated to a conflict re-drive on an account that does not escalate repairs (escalate_repairs: false), so this drive starts no conflict-resolution pass and leaves the tree untouched.`;
}

async function attemptConflictRepair(
  context: DriveRoundContext,
  base: string,
  conflictBudget: number,
  reasonLine: string,
): Promise<number | "continue" | undefined> {
  if (context.dryRun || context.agent.length === 0) {
    console.error(
      `(dry-run) would run a conflict-resolution pass against ${fixRemote()}/${base}`,
    );
    return 9;
  }
  const mailboxBeforeConflictRepair = await context.mailboxCheckpoint();
  if (typeof mailboxBeforeConflictRepair === "number")
    return mailboxBeforeConflictRepair;
  if (mailboxBeforeConflictRepair === "resumed") return "continue";
  console.error(
    `PR #${context.pr} conflicts with its base and has nothing left that the drive can work.`,
  );
  console.error(reasonLine);
  console.error(
    // A peek, not a charge — see the CI-repair call site's own
    // comment for why.
    `  Running conflict-resolution pass ${context.conflictRepairs + 1}/${conflictBudget} (DRIVE_PR_CONFLICT_REPAIR_ROUNDS=${conflictBudget}; 0 stops here instead).`,
  );
  const settleMerge = await beforeConflictPass(context.pr, context.held);
  // The repair dispatches ahead of the round's own refresh: resolve the
  // policy base again, for a pull request retargeted since.
  await announcePolicyBase(context.pr);
  const resolve = await runRepairPass(
    context.agent,
    context.held,
    "conflict-resolve",
    base,
    context.mailboxCheckpoint,
    undefined,
    undefined,
    undefined,
    rearmPass(context),
  );
  // Same mailbox handling as the CI-repair call site above — see its
  // own comments for why.
  if (!resolve.dispatched) {
    if (resolve.resumed) return "continue";
    return resolve.code;
  }
  // Confirmed dispatch — NOW commit the charge.
  context.conflictRepairs += 1;
  if (driverRuntime.compromised !== "") {
    await rejoinConflictTakeover(context);
    return "continue";
  }
  const unsettledTree = keepConflictSettlement(
    context.pr,
    resolve,
    await settleMerge(),
  );
  return await conflictPassOutcome(context, resolve, unsettledTree);
}

async function conflictPassOutcome(
  context: DriveRoundContext,
  resolve: Extract<RepairDispatch, { dispatched: true }>,
  unsettledTree: boolean,
): Promise<number | "continue" | undefined> {
  // Same post-pass mailbox precedence as the CI-repair call site
  // above — see its own comment for why.
  if (resolve.postPassMailboxExit !== null) return resolve.postPassMailboxExit;
  if (resolve.postPassStop !== undefined) return resolve.postPassStop;
  // Same PR_NOT_OPEN preservation as the CI-repair call site above —
  // see its own comment for why.
  if (resolve.code === 5) {
    console.error(
      `PR #${context.pr} stopped being open during the conflict-resolution pass; stopping.`,
    );
    return 5;
  }
  if (resolve.providerWall != null)
    return await handleRepairProviderWall(
      resolve.providerWall,
      context,
      resolve.providerIdentity,
      // The pass was charged above; when that spent the last conflict-repair
      // attempt, a reopened window has nothing left to retry — parking lets a
      // re-arm after the reset start a fresh budget, where sleeping would hold
      // this drive's locks for hours to reach the same stop.
      context.conflictRepairs < conflictRepairRounds()
        ? undefined
        : "no conflict-resolution pass remains to use the reopened window",
    );
  // A tree the driver could not settle is not retried over, held or not.
  if (resolve.pushHeld === true && !unsettledTree) {
    // A push refused by a mailbox `hold-push` directive is an interruption,
    // not a spent conflict repair: give the allowance back, wait out the hold
    // within its bound, and let the loop re-run the conflict round.
    context.conflictRepairs = Math.max(0, context.conflictRepairs - 1);
    return await waitOutPushHold(
      context,
      driverRuntime.passRound ?? 0,
      "conflict-resolution pass's push",
    );
  }
  if (resolve.code === 0) return "continue";
  console.error(
    "the conflict-resolution pass failed; stopping with the manual fix below.",
  );
  return undefined;
}

async function rejoinConflictTakeover(
  context: DriveRoundContext,
): Promise<void> {
  // Rejoin the takeover stop before continuing to the next round gate.
  if (
    driverRuntime.passStopWitness !== null &&
    !(await driverRuntime.passStopWitness)
  ) {
    context.held.length = 0;
  }
}

/**
 * Record what settling the tree observed, when the pass's report owes it, and
 * say whether the tree was left unsettled. A held push re-runs the round, so
 * its report is not yet owed — unless the tree could not be settled, which
 * stops the drive instead of retrying over it.
 */
function keepConflictSettlement(
  pr: string,
  resolve: Extract<RepairDispatch, { dispatched: true }>,
  settlement: MergeSettlement | null,
): boolean {
  const unsettledTree = settlement !== null && !settlement.settled;
  const failed = resolve.code !== 0 && resolve.providerWall == null;
  if (
    (resolve.pushHeld !== true || unsettledTree) &&
    (settlement !== null || failed)
  )
    recordConflictSettlement(pr, resolve.code, settlement?.report ?? null);
  return unsettledTree;
}

/** Keep the observed cleanup with the pass's own explanation, when it wrote one. */
function recordConflictSettlement(
  pr: string,
  code: number,
  settlement: string | null,
): void {
  const launch = launchOf(process.env);
  const stateDir = process.env.DRIVE_PR_STATE_DIR;
  const { passRound, passStartedAt } = driverRuntime;
  if (
    launch === null ||
    !stateDir ||
    passRound === null ||
    passStartedAt === null
  )
    return;
  try {
    const previous = readRoundReport(
      stateDir,
      pr,
      launch,
      passRound,
      passStartedAt,
    );
    if (previous !== null && settlement === null) return;
    const reason =
      previous?.concluded ?? `The conflict-resolution pass exited ${code}.`;
    writeRoundReport(stateDir, {
      schema: ROUND_REPORT_SCHEMA,
      pr: Number(pr),
      launch,
      round: passRound,
      at: currentIso(),
      report: {
        ...(previous ?? {
          schema: CLOSING_REPORT_SCHEMA,
          suggested_next: {
            step: "Read the conflict-resolution stop and retry the merge once the worktree is ready.",
            owner: "person",
            act: "Investigate",
          },
          evidence: [`pr:#${pr}`],
        }),
        concluded: cutTo(
          settlement === null ? reason : `${settlement} ${reason}`,
          CONCLUDED_MAX,
        ),
      },
    });
  } catch (error) {
    swallow(error, "the conflict-resolution settlement could not be recorded");
  }
}
