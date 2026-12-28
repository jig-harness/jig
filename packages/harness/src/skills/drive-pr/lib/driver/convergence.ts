/** Order convergence checks so every remote wait precedes final local certification. */
import { scriptArgv } from "../scripts.ts";
import type { DriveRoundContext } from "./round-context.ts";

import {
  prepareConvergenceWorktree,
  finishConvergence,
} from "./convergence-worktree.ts";

import { settleConvergedReady } from "./convergence-ready.ts";

import { awaitReadyReviewers } from "./ready-reviewers.ts";

import {
  releaseAndReadFinalCi,
  checkFinalCiStatus,
  requiredFailureMayBeStale,
  evaluateFinalCi,
} from "./convergence-ci.ts";
import { PROBE_STOP_REASON_MAX } from "../status/probe-stop.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { publicReleaseHoldInstruction } from "../state/stop-ci-hold-record.ts";
import { readCiState } from "../ci-hold-state.ts";
import {
  ciHoldTimeoutSeconds,
  run,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import {
  childFailureDetail,
  logChildStderr,
  stopReadyFailureCiHold,
} from "./failure-stop.ts";
import { ciHold } from "./paths.ts";
import { pendingRetryDisposition } from "./ci-recovery.ts";
import { driverRuntime } from "./runtime.ts";
import { SINGLE_INSTANCE_LOCK_EXIT } from "./settings.ts";

/** Whether the Ready-mark error leaves no CI-hold transition for this driver to settle. */
function nothingToSettle(
  context: DriveRoundContext,
  status: Record<string, unknown>,
): boolean {
  if (context.dryRun) return true;
  const reviewer = status.reviewer as { reviewedShaSource?: unknown } | null;
  return reviewer?.reviewedShaSource === "draft-skip";
}

function stopWithHoldRecovery(
  reason: string,
  instruction: string,
  detail = "",
): void {
  const recovery = `${reason} For guarded release, run ${instruction}`;
  if (recovery.length + 1 <= PROBE_STOP_REASON_MAX) {
    stopReadyFailureCiHold(`${recovery}.${detail}`);
    return;
  }
  console.error(recovery);
  stopReadyFailureCiHold(
    `${reason} See the drive output for the full guarded release command.${detail}`,
  );
}

/** Release a drive-owned transition only at the head certified by convergence. */
async function settleHoldAfterReadyError(
  context: DriveRoundContext,
  status: Record<string, unknown>,
  head: string,
): Promise<void> {
  if (nothingToSettle(context, status)) return;

  const hold = await readCiState(context.pr);
  if (hold === null || hold.phase === "released") return;

  if (hold.phase === "acquiring") {
    stopReadyFailureCiHold(
      "The drive could not verify which label transition its interrupted hold acquisition created.",
    );
    return;
  }

  const transition = hold.phase === "held" ? hold.eventId : hold.heldEventId;
  const args = [
    "release",
    context.pr,
    "--expect-head",
    head,
    "--expect-transition",
    transition,
  ];
  const instruction = publicReleaseHoldInstruction(context.pr, {
    head,
    transition,
  });
  if (hold.adopted === true) {
    stopWithHoldRecovery("The drive kept an adopted CI hold.", instruction);
    return;
  }
  const release = await run(scriptArgv(ciHold, args), {
    timeoutSec: ciHoldTimeoutSeconds(),
  });
  logChildStderr(release);
  if (release.code === 0) {
    console.error(
      "Settled the CI hold on the reviewed head after the Ready-mark error.",
    );
    return;
  }
  stopWithHoldRecovery(
    "CI hold release was not confirmed.",
    instruction,
    ` The release reported ${childFailureDetail(release)}.`,
  );
}

export async function runConvergencePhase(
  context: DriveRoundContext,
  status: Record<string, unknown>,
): Promise<number | "continue"> {
  const prepareConvergenceWorktreeResult = await prepareConvergenceWorktree(
    status,
    context,
  );
  if (typeof prepareConvergenceWorktreeResult !== "object")
    return prepareConvergenceWorktreeResult;
  const { reviewedHead, economy } = prepareConvergenceWorktreeResult;
  {
    const stage = await settleConvergedReady(context, status);
    // Ready marking may wait for its full deadline. The heartbeat can detect
    // a takeover while it waits, so do not release a CI hold after ownership
    // has moved to another driver.
    if (driverRuntime.compromised !== "") {
      console.error(
        `drive.ts: the ${driverRuntime.compromised} lock was recovered by another driver — not settling the CI hold after Ready marking.`,
      );
      return SINGLE_INSTANCE_LOCK_EXIT;
    }
    if (stage === DRIVE_EXIT.INDETERMINATE)
      await settleHoldAfterReadyError(context, status, reviewedHead);
    if (stage !== null) return stage;
  }
  {
    // Before the CI hold is released: what the summoned reviewers post is
    // worked while the hold still stands.
    const stage = await awaitReadyReviewers(context, status, reviewedHead);
    // Its forge reads take time too: the release below needs the lock still held.
    if (driverRuntime.compromised !== "") {
      console.error(
        `drive.ts: the ${driverRuntime.compromised} lock was recovered by another driver — not releasing the CI hold after reading the reviewers.`,
      );
      return SINGLE_INSTANCE_LOCK_EXIT;
    }
    if (stage !== null) return stage;
  }
  const releaseAndReadFinalCiResult = await releaseAndReadFinalCi(
    context,
    reviewedHead,
  );
  if (typeof releaseAndReadFinalCiResult !== "object")
    return releaseAndReadFinalCiResult;
  const { finalStatus, finalStatusRes, finalVerdict, finalCi, finalCiSignals } =
    releaseAndReadFinalCiResult;
  // A requested retry is authoritative even while an unrelated workflow keeps
  // the aggregate verdict pending. Check it before that ordinary pending path
  // can return, so its bounded witness always advances.
  const pendingRetry = await pendingRetryDisposition(context, reviewedHead);
  if (pendingRetry !== null) return pendingRetry;
  const checkFinalCiStatusResult = await checkFinalCiStatus(
    finalStatus,
    reviewedHead,
    finalStatusRes,
    finalVerdict,
    finalCi,
    context,
    finalCiSignals,
  );
  if (typeof checkFinalCiStatusResult !== "object")
    return checkFinalCiStatusResult;
  const {
    finalFailingNames,
    finalFailingCheckRunNames,
    finalFailingStatusNames,
  } = checkFinalCiStatusResult;
  const requiredFailureMayBeStaleResult = await requiredFailureMayBeStale(
    context,
    finalCi,
    finalFailingNames,
    finalFailingCheckRunNames,
    finalFailingStatusNames,
  );
  if (typeof requiredFailureMayBeStaleResult !== "object")
    return requiredFailureMayBeStaleResult;
  const { staleRequiredFailure } = requiredFailureMayBeStaleResult;
  {
    const stage = await evaluateFinalCi(
      finalVerdict,
      staleRequiredFailure,
      context,
      finalCi,
      reviewedHead,
      finalCiSignals,
      {
        checkRunNames: finalFailingCheckRunNames,
        statusNames: finalFailingStatusNames,
        runs: finalStatus.failingRuns,
        statuses: finalStatus.failingStatuses,
      },
    );
    if (stage !== null) return stage;
  }
  return await finishConvergence(context, reviewedHead, economy);
}
