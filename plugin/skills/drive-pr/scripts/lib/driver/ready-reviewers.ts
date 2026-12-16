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
 * only then reports convergence. The wait is bounded per head
 * (`DRIVE_PR_READY_REVIEW_WAIT`); its expiry is a distinct, retry-safe stop.
 */
import { currentMs } from "../../../../../shared/time.ts";
import { sleep } from "../cli.ts";
import { draftSkippersRan } from "../announce-draft-skippers.ts";
import { draftSkippingReviewersFrom } from "../overlay.ts";
import type { DriveRoundContext, ReadyReviewWait } from "./round-context.ts";
import { stopFinalCi } from "./failure-stop.ts";
import { recordNotSettledStop } from "./not-settled-stop.ts";
import { FINAL_CI_POLL_SECONDS, readyReviewWaitSeconds } from "./settings.ts";
import { sayWaiting } from "./wait-line.ts";
import type { FinalCiSignals } from "../final-ci-wait.ts";

/** Whether the wait on the current head has used up its bound. */
export function readyReviewWaitSpent(context: DriveRoundContext): boolean {
  const wait = context.readyReviewWait;
  return (
    wait?.waited === true &&
    currentMs() - wait.since >= readyReviewWaitSeconds() * 1000
  );
}

/**
 * The reviewers to wait for, or an exit code when the list is malformed. An
 * unreadable base policy falls back to the configuration the drive runs
 * under, said once on stderr when that names reviewers.
 */
function namedReviewers(context: DriveRoundContext): string[] | number {
  try {
    const { apps, fromConfiguration } = draftSkippingReviewersFrom(true);
    if (
      fromConfiguration &&
      apps.length > 0 &&
      context.readyReviewWait?.fallbackSaid !== true
    ) {
      console.error(
        "the base branch's policy cannot be read, so the reviewers to wait for (review.draft_skipping_reviewers) come from this drive's own configuration",
      );
      context.readyReviewWait = {
        head: "",
        since: 0,
        waited: false,
        ...context.readyReviewWait,
        fallbackSaid: true,
      };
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

/** The wait for `head`: the running one, or a fresh one when the reviewers are pending anew. */
function waitFor(context: DriveRoundContext, head: string): ReadyReviewWait {
  const current = context.readyReviewWait;
  if (current?.head === head && current.waited) return current;
  context.readyReviewWait = {
    head,
    since: currentMs(),
    waited: true,
    fallbackSaid: current?.fallbackSaid === true,
  };
  return context.readyReviewWait;
}

/** The reviewers have run: gate once more if this drive waited, so their findings are read. */
function reported(context: DriveRoundContext, head: string): "continue" | null {
  const wait = context.readyReviewWait;
  if (wait === null || !wait.waited) return null;
  // Settled either way: a spent wait on an earlier head must not go on
  // clearing the final-CI wait of this one.
  wait.waited = false;
  if (wait.head !== head) return null;
  console.error(
    "the reviewers that skip drafts have reported on this head; gating once more to read what they posted",
  );
  return "continue";
}

function stopWaiting(
  context: DriveRoundContext,
  apps: readonly string[],
  head: string,
  problem: { code: "not-yet" | "unreadable"; reason: string },
): number {
  const limit = readyReviewWaitSeconds();
  const found =
    problem.code === "unreadable"
      ? "could not be read to have reported"
      : "have not reported";
  console.error(
    `review converged on PR #${context.pr}, but the reviewers that skip drafts (${apps.join(", ")}) ${found} on ${head}: ${problem.reason}.`,
  );
  if (context.dryRun) {
    const would = `a dry run does not wait; a drive waits up to ${limit} second(s)`;
    console.error(`  (dry-run) ${would}`);
    return stopNotSettled(problem.reason, would);
  }
  console.error(
    `  Waited ${limit} second(s) (DRIVE_PR_READY_REVIEW_WAIT; 0 stops on the first missing report).`,
  );
  console.error(
    "  Re-arm the drive once they have reported, or raise the wait. A reviewer that skips or pauses on Ready heads never reports:",
  );
  console.error(
    "  remove it from review.draft_skipping_reviewers rather than wait for it.",
  );
  if (problem.code === "unreadable")
    return stopFinalCi(
      "read the draft-skipping reviewers' evidence",
      problem.reason,
      "read",
      true,
    );
  return stopNotSettled(problem.reason, "the wait is spent");
}

function stopNotSettled(reason: string, why: string): number {
  recordNotSettledStop(
    "READY_REVIEWERS_PENDING",
    `the reviewers that skip drafts have not reported (${why}): ${reason}`,
  );
  return 4;
}

async function pending(
  context: DriveRoundContext,
  apps: readonly string[],
  head: string,
  problem: { code: "not-yet" | "unreadable"; reason: string },
  signals: FinalCiSignals | null,
): Promise<number | "continue"> {
  if (context.dryRun) return stopWaiting(context, apps, head, problem);
  const wait = waitFor(context, head);
  if (currentMs() - wait.since >= readyReviewWaitSeconds() * 1000)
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
