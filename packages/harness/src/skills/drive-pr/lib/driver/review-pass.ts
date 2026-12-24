/** Interpret one review pass only after process cleanup and ownership checks settle. */
import type { DriveRoundContext } from "./round-context.ts";

import { prepareReviewPass, dispatchReviewPass } from "./review-dispatch.ts";

import { passExitDisposition } from "./settings.ts";

import { handleFailedReviewPass } from "./review-failure.ts";

import { reportPassLeftovers } from "./restart.ts";

import { clearPendingVerdicts } from "../state/pass-handoff.ts";

import { resolveStateDir } from "../state/store.ts";
import { clearPassFinish, readPassFinish } from "../state/pass-finish.ts";
import type { Report } from "../finish-round-report.ts";
import { launchOf } from "../../../../../../../plugin/shared/launched-session.ts";
import { CHECK_RUNS_UNREADABLE_EXIT } from "./settings.ts";
import { driverRuntime } from "./runtime.ts";
import { incompletePassExit } from "./incomplete-pass.ts";
import { restartAfterPendingTasks } from "./pending-background.ts";
import { measureStop } from "./stop-measure.ts";
import { recordProbeStop } from "../status/probe-stop.ts";
import { runDriveState } from "../state/client.ts";
import { waitOutPushHold } from "./push-hold.ts";

/** A launch-bound finish result outranks an arbitrary pass wrapper's exit. */
export function hasCheckRunsUnreadableFinish(
  finish: Report | null,
  timedOut: boolean,
): finish is Report & { state: "CHECK_RUNS_UNREADABLE" } {
  // A driver-enforced timeout proves the pass did not complete; a report left
  // by an earlier finish attempt must not mask that cancellation.
  return !timedOut && finish?.state === "CHECK_RUNS_UNREADABLE";
}

/** The pages a finish record says the listing read; a count that is not a
 * whole number is unknown, as an absent one is, since the record is a file. */
export function pagesRead(finish: Report): number | null {
  const pages = finish.listingPagesRead;
  return typeof pages === "number" && Number.isSafeInteger(pages) && pages >= 0
    ? pages
    : null;
}

/** The probe reason for a pass's listing stop: the validated page count the
 * record carries apart from finish-round's reason comes first, so the probe's
 * length bound can only cut the unrestricted reason. */
function passListingReason(finish: Report, read: string): string {
  const own =
    typeof finish.reason === "string" && finish.reason.trim() !== ""
      ? finish.reason
      : null;
  const base =
    "the review pass could not read the head's check-runs listing whole";
  return own === null ? `${base}${read}` : `${base}${read}: ${own}`;
}

/** Stop the drive on the listing stop a pass's finish record reports. */
async function stopOnPassListing(
  context: DriveRoundContext,
  finish: Report,
  round: number,
): Promise<number> {
  // The pass process can be an agent or an arbitrary wrapper, so its exit
  // code does not attest to finish-round's result. The report is bound to
  // this launch and round, and a later successful finish overwrites it.
  const mailboxAfterListingStop = await context.mailboxCheckpoint();
  if (typeof mailboxAfterListingStop === "number")
    return mailboxAfterListingStop;
  const pages = pagesRead(finish);
  driverRuntime.stopListingPages = pages;
  if (pages === null && finish.listingPagesRead != null)
    console.error(
      `pass finish record carried an unusable page count (${JSON.stringify(finish.listingPagesRead)}); the pages read are unknown`,
    );
  const read = pages === null ? "" : ` after ${pages} page(s)`;
  console.error(
    `pass reported CHECK_RUNS_UNREADABLE${read} on round ${round}; stopping`,
  );
  await reportPassLeftovers("What the pass left in the tree:");
  driverRuntime.stopLeftWork = await measureStop();
  // Recorded as the drive's own listing stop is, so the handoff narrative,
  // the stop line and the ledger's stop event carry the class and the pages.
  // Its marker is printed last, so the bounded output tail a dispatcher keeps
  // still holds it after a long list of leftovers.
  driverRuntime.stopProbe = recordProbeStop(CHECK_RUNS_UNREADABLE_EXIT, {
    state: "CHECK_RUNS_UNREADABLE",
    reason: passListingReason(finish, read),
  });
  return CHECK_RUNS_UNREADABLE_EXIT;
}

/**
 * Whether a mailbox `hold-push` refused the pass's push. The pass command's
 * own exit code does not prove that — it is an arbitrary command whose exit
 * space is its own — so only the launch- and round-bound finish record
 * `finish-round.ts` writes after `guarded-push.ts` returned the refusal
 * counts. A driver-enforced timeout outranks it.
 */
function isPushHeld(timedOut: boolean, finish: Report | null): boolean {
  return !timedOut && finish?.state === "PUSH_HELD";
}

/** Give back the attempt a held pass was charged at dispatch: it is an interruption, not a completed attempt. */
async function refundHeldAttempt(
  context: DriveRoundContext,
  round: number,
): Promise<void> {
  const refund = await runDriveState(["refund-attempt", context.pr], {
    stderr: "inherit",
  });
  if (refund.code !== 0)
    console.error(
      `drive.ts: could not give back round ${round}'s attempt after a held push (drive-state.ts exited ${refund.code}); the attempt stays counted.`,
    );
}

type DispatchedPass = Exclude<
  Awaited<ReturnType<typeof dispatchReviewPass>>,
  number | "continue"
>;

/**
 * What a pass that exited 0, or whose push was held, left running is stopped,
 * or witnessed gone, before any verdict from its finish record releases the
 * drive's locks or a held round runs again. `null` when nothing is scanned.
 */
async function stopPassTasks(
  context: DriveRoundContext,
  round: number,
  baseEnv: NodeJS.ProcessEnv,
  pass: DispatchedPass,
  scan: boolean,
): Promise<number | "continue" | null> {
  if (!scan) return null;
  return await restartAfterPendingTasks(
    context,
    round,
    baseEnv,
    pass.passHandle?.pid,
    pass.passStartTicks,
    pass.ancestors,
    pass.passCgroup,
    pass.passCgroupNamespace,
  );
}

/**
 * A pass that completed has acted on what it was carried. Until one does (a
 * quota wall retried, say), every pass is told again. Whether it pushed what
 * it inherited is not taken on its word: the next gate measures the tree
 * again (`unpushed.ts`) and hands on any commit it left unpushed. The exit of
 * an incomplete pass, or `null`.
 */
async function settleCompletedPass(
  context: DriveRoundContext,
): Promise<number | null> {
  const incomplete = await incompletePassExit(context.pr);
  if (incomplete !== null) return incomplete;
  context.settleWorktree = false;
  context.passNotice = "";
  context.carriedNotice = "";
  clearPendingVerdicts(await resolveStateDir(), context.pr);
  context.inheritedHead = "";
  // Edits the tree held before this pass ran are not its to hand on.
  context.uncommittedBeforePass = context.uncommittedMeasured;
  context.inheritsOperation = false;
  return null;
}

export async function runReviewPassPhase(
  context: DriveRoundContext,
  apiHead: string,
  round: number,
): Promise<number | "continue" | "passed"> {
  const prepareReviewPassResult = await prepareReviewPass(context, round);
  if (typeof prepareReviewPassResult !== "object")
    return prepareReviewPassResult;
  const { prepared, baseEnv, passDeadlineSec } = prepareReviewPassResult;
  // A record from an earlier attempt of this launch and round (a deadline
  // restart on the same head) must not answer for this one.
  clearPassFinish(await resolveStateDir(), context.pr);
  const dispatchReviewPassResult = await dispatchReviewPass(
    context,
    apiHead,
    round,
    prepared,
    baseEnv,
  );
  if (typeof dispatchReviewPassResult !== "object")
    return dispatchReviewPassResult;
  const { passRes, passHandle, passStartedAt, preexistingSnapshot } =
    dispatchReviewPassResult;
  const stateDir = await resolveStateDir();
  const finish = readPassFinish(
    stateDir,
    context.pr,
    launchOf(process.env) ?? "",
    round,
  );
  const disposition = passExitDisposition(passRes.code);
  const pushHeld = isPushHeld(passRes.timedOut, finish);
  const pending = await stopPassTasks(
    context,
    round,
    baseEnv,
    dispatchReviewPassResult,
    disposition.kind === "ok" || pushHeld,
  );
  if (typeof pending === "number") return pending;
  if (hasCheckRunsUnreadableFinish(finish, passRes.timedOut))
    return await stopOnPassListing(context, finish, round);
  // A push refused by a mailbox `hold-push` directive is not a failed pass:
  // give back the attempt charged at dispatch and wait for the hold to clear.
  if (pushHeld) {
    await refundHeldAttempt(context, round);
    return await waitOutPushHold(context, round);
  }
  if (pending !== null) return pending;
  const incomplete =
    disposition.kind === "ok" ? await settleCompletedPass(context) : null;
  if (incomplete !== null) return incomplete;
  // A directive sent WHILE this pass ran must still be honored before a
  // non-success terminal result for it is reported, PR_NOT_OPEN included.
  // NOT extended to the
  // SUCCESS path below (no `disposition.kind === 'ok'` branch exists here
  // — the function falls through to mark-ready and the held-batch drain
  // instead): checking unconditionally, before `disposition` is computed,
  // would break the documented "a running pass is allowed to complete,
  // including its post-round Ready transition, before the next
  // checkpoint" guarantee.
  // A round that succeeded reaches mark-ready regardless of a directive
  // that arrived while it ran; it already re-checks the mailbox at the top
  // of the next iteration in the ordinary course of looping.
  // `clear`/`resumed` both fall through to reporting PR_NOT_OPEN — the
  // pass already found this out, so a live pause only delays WHEN it is
  // reported, never what it was; `stopped`/`pause-timeout`/`unreadable`
  // return their own exit code in its place.
  if (disposition.kind === "not-open") {
    const mailboxAfterNotOpen = await context.mailboxCheckpoint();
    if (typeof mailboxAfterNotOpen === "number") return mailboxAfterNotOpen;
    console.error(
      `pass reported the PR is no longer open on round ${round}; stopping`,
    );
    await reportPassLeftovers("What the pass left in the tree:");
    return disposition.exit;
  }
  if (disposition.kind === "failed" || passRes.timedOut) {
    return await handleFailedReviewPass(
      passRes,
      passDeadlineSec,
      round,
      passHandle,
      context,
      passStartedAt,
      preexistingSnapshot.files,
      prepared,
      preexistingSnapshot,
      { kind: "failed", exit: 1 },
    );
  }

  return "passed";
}
