/**
 * Converging on a Ready pull request waits for the reviewers that skip drafts.
 *
 * Marking a draft Ready is what summons the reviewers
 * `review.draft_skipping_reviewers` names, and they report after the drive's
 * own gate has already come back clean. A converged gate therefore asks
 * `draftSkippersRan` (the merge-ready announcement's own question) before the
 * CI hold is released: while a named reviewer has not run on the head since
 * the Ready mark the drive waits, once they have it gates one more time so
 * what they posted is read and worked like any other round's findings, and
 * only then reports convergence. The first positive observation on a head
 * re-gates once even when the drive had not waited, because a reviewer can
 * complete between the converged status read and this check. The wait is bounded per head
 * (`DRIVE_PR_READY_REVIEW_WAIT`); its expiry is a distinct stop, as is a
 * reviewer that answers it will not review the head, which no wait changes.
 */
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import { sleep } from "../../../../../../../plugin/shared/drive/cli.ts";
import { draftSkippersRan } from "../announce-draft-skippers.ts";
import {
  draftSkippingReviewersFor,
  lastReadDraftSkippingReviewers,
} from "../../../../../../../plugin/shared/drive/overlay.ts";
import type { DriveRoundContext } from "./round-context.ts";
import { stopFinalCi } from "./failure-stop.ts";
import { recordNotSettledStop } from "./not-settled-stop.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { FINAL_CI_POLL_SECONDS, readyReviewWaitSeconds } from "./settings.ts";
import { sayWaiting } from "./wait-line.ts";
import type { FinalCiSignals } from "../final-ci-wait.ts";

interface Problem {
  code: "not-yet" | "declined" | "unreadable";
  reason: string;
}

/** Whether the wait under way has used up its bound. */
export function readyReviewWaitSpent(context: DriveRoundContext): boolean {
  const { wait } = context.readyReviewers;
  return (
    wait !== null && currentMs() - wait.since >= readyReviewWaitSeconds() * 1000
  );
}

/**
 * The reviewers to wait for, or an exit code when the list is malformed or
 * no trusted source names it. A base policy that does not read is answered by
 * the list the drive last read, or by the user and environment layers it
 * runs under (never the pull request's checkout), and said once on stderr
 * whatever that list holds: nobody to wait for must not pass for a policy
 * that names nobody.
 */
function namedReviewers(context: DriveRoundContext): string[] | number {
  const known = context.readyReviewers;
  try {
    const lastRead =
      known.lastRead ?? lastReadDraftSkippingReviewers(context.pr);
    const { apps, unreadable, trusted } = draftSkippingReviewersFor(
      lastRead,
      context.pr,
    );
    if (unreadable === null) {
      known.lastRead = apps;
      known.unreadableSaid = false;
    } else if (!trusted) {
      console.error(
        `the review has no open work on PR #${context.pr}, but review.draft_skipping_reviewers cannot be read: ${unreadable}, and no list has been read from the base branch and no user or environment layer names the reviewers to wait for.`,
      );
      console.error(
        "  The list fails closed: the pull request's own configuration, an overlay and the checkout are not trusted to say which reviewers a drive must wait for.",
      );
      return stopFinalCi(
        "read review.draft_skipping_reviewers",
        `${unreadable}; no trusted list names the reviewers to wait for`,
        "read",
        true,
      );
    } else if (!known.unreadableSaid) {
      known.unreadableSaid = true;
      const source =
        lastRead === null
          ? "the user and environment configuration this drive runs under"
          : "the list it last read";
      console.error(
        `review.draft_skipping_reviewers: ${unreadable}; taking ${source}, which names ${apps.length === 0 ? "no reviewer to wait for" : apps.join(", ")}`,
      );
    }
    return apps;
  } catch (error) {
    return stopFinalCi(
      "read review.draft_skipping_reviewers",
      error instanceof Error ? error.message : String(error),
      "tool",
    );
  }
}

/**
 * The reviewers have run: gate once more so their findings are read. The
 * first positive observation on a head gates at once, even when the drive
 * had not waited: a reviewer can complete between the converged status read
 * and this check, and its findings would otherwise go unread. Bounded to one
 * re-gate per head.
 */
function reported(context: DriveRoundContext, head: string): "continue" | null {
  const { wait } = context.readyReviewers;
  context.readyReviewers.wait = null;
  if (context.readyReviewers.reGatedHead === head) return null;
  context.readyReviewers.reGatedHead = head;
  console.error(
    wait?.head === head
      ? "the reviewers that skip drafts have reported on this head; gating once more to read what they posted"
      : "the reviewers that skip drafts may have completed after this gate read the pull request; gating once more to read what they posted",
  );
  return "continue";
}

const FOUND: Record<Problem["code"], string> = {
  "not-yet": "have not all reported on",
  declined: "will not all review",
  unreadable: "could not be read to have reported on",
};

/** What a person does about the stop, by what ended the wait. */
function remedy(context: DriveRoundContext, problem: Problem): string {
  const limit = readyReviewWaitSeconds();
  if (problem.code === "declined")
    return "Waiting brings no review: have the reviewer review this head, or remove it from review.draft_skipping_reviewers on the base branch, then re-arm.";
  if (context.dryRun)
    return `(dry-run) a drive waits up to ${limit} second(s) for them (DRIVE_PR_READY_REVIEW_WAIT).`;
  return `Waited ${limit} second(s) (DRIVE_PR_READY_REVIEW_WAIT). Re-arm once they have reported, or remove a reviewer that does not run on Ready heads from review.draft_skipping_reviewers on the base branch.`;
}

function stopWaiting(
  context: DriveRoundContext,
  apps: readonly string[],
  head: string,
  problem: Problem,
): number {
  context.readyReviewers.wait = null;
  console.error(
    `the review has no open work on PR #${context.pr}, but the reviewers that skip drafts (${apps.join(", ")}) ${FOUND[problem.code]} ${head}: ${problem.reason}.`,
  );
  console.error(`  ${remedy(context, problem)}`);
  if (problem.code === "unreadable")
    return stopFinalCi(
      "read whether the reviewers that skip drafts have run",
      problem.reason,
      "read",
      true,
    );
  recordNotSettledStop(
    problem.code === "declined"
      ? "READY_REVIEWER_DECLINED"
      : "READY_REVIEWERS_PENDING",
    `the reviewers that skip drafts ${FOUND[problem.code]} the Ready head: ${problem.reason}`,
  );
  return DRIVE_EXIT.NOT_SETTLED;
}

async function pending(
  context: DriveRoundContext,
  apps: readonly string[],
  head: string,
  problem: Problem,
  signals: FinalCiSignals | null,
): Promise<number | "continue"> {
  if (context.readyReviewers.wait?.head !== head)
    context.readyReviewers.wait = { head, since: currentMs() };
  if (
    context.dryRun ||
    problem.code === "declined" ||
    readyReviewWaitSpent(context)
  )
    return stopWaiting(context, apps, head, problem);
  sayWaiting(
    context,
    `review converged; waiting for the reviewers that skip drafts: ${problem.reason}`,
    `ready-reviewers ${head} ${problem.code}`,
  );
  context.finalCiWait.remember(head, signals, false);
  await sleep(FINAL_CI_POLL_SECONDS);
  return "continue";
}

/**
 * Hold a converged gate until the named reviewers have run on `head`.
 * `null` lets convergence proceed, `"continue"` re-gates, a number ends the
 * drive.
 */
export async function awaitReadyReviewers(
  context: DriveRoundContext,
  status: Record<string, unknown>,
  head: string,
): Promise<number | "continue" | null> {
  // A draft this drive keeps is not summoning anyone. A lagging read of the
  // draft flag right after this run's own mark is not that case.
  if (status.draft === true && !context.markedReadyThisRun) return null;
  const apps = namedReviewers(context);
  if (typeof apps === "number") return apps;
  if (apps.length === 0) return null;
  const signals = await context.finalCiWait.prime();
  const ran = await draftSkippersRan(context.pr, head, {
    apps,
    readyExpected: context.markedReadyThisRun,
  });
  if (ran.ok) return reported(context, head);
  return await pending(context, apps, head, ran.failure, signals);
}
