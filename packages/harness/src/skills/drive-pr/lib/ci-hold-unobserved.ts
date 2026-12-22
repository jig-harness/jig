/**
 * What `ci-hold.ts ensure` does about a required check that already failed on
 * the head, and what it does while the checks the hold waits for have not
 * completed: push the repair unheld, recover a cancelled run, park a required
 * check no workflow run ever reported or every run skipped, or tell the caller to wait.
 *
 * `ensure` prints the hold's outcome on stdout: `added`, `owned`, `adopted`,
 * or one of the outcomes that push unheld: `disabled`, `conflicting`,
 * `workflow-change` (a required check never ran on the head, or only skipped
 * there, and the push changes the workflows), `timed-out` (a required check's
 * job stopped at its time limit) or `required-check-failed` (the push replaces
 * a head on which a required check run or commit status already failed). The
 * failure is read before the hold is acquired, whether or not the other required
 * checks have finished: a completed failure meets the hold precondition, and
 * a hold over that head could never converge. At exit 8 it prints
 * `missing-required-run` when it parked a required check with no run on the
 * head past the grace, `skipped-required-run` when it parked a required check
 * whose runs that count on the head are all completed skips, and nothing when
 * the cancelled-run recovery parked `cancelled-ci`.
 */
import { recoverCancelledOnHead } from "./cancelled-recovery-live.ts";
import { isTimedOut, recoveryExit } from "./cancelled-recovery-reads.ts";
import {
  type CheckRunLite,
  type LabelTransition,
  reportsConflict,
  requiredFailedOnHead,
  statusCouldDecide,
} from "./ci-hold.ts";
import { ghCall } from "../../../../../../plugin/shared/drive/proc.ts";
import { listingStopExit } from "./ci-proof.ts";
import { driverRuntime } from "./driver/runtime.ts";
import {
  stopOnMissingRequiredRun,
  type MissingRunAnswer,
} from "./missing-required-run-live.ts";
import { MISSING_RUN_PARK_KEY } from "./missing-required-run.ts";
import {
  type ReleaseFloor,
  SKIPPED_RUN_PARK_KEY,
} from "./skipped-required-run.ts";
import { stopOnSkippedRequiredRun } from "./skipped-required-run-live.ts";
import { readCommitStatuses } from "./status/evidence.ts";
import { DRIVE_EXIT } from "./status/terminal-states.ts";

/**
 * A job the runner stopped at its time limit is a failure to repair: with no
 * other recovery outstanding and no missing-run wait, the round's push may
 * carry the repair. A missing-run `wait` (including a failed read) outranks
 * this escape; a run that concluded `timed_out` still yields to the repair
 * as a failed required check, since a misread there costs only CI minutes.
 */
export function timedOutEscape(
  timedOut: boolean,
  missing: MissingRunAnswer,
): boolean {
  return timedOut && missing !== "wait";
}

interface UnobservedHold {
  required: readonly string[];
  apps: ReadonlyMap<string, readonly number[]> | undefined;
  runs: readonly CheckRunLite[];
  /** The hold's newest transition, `null` when it was never added. */
  latest: LabelTransition | null;
  /** After a release, the runs that count: those after it and its watermark. */
  floor?: ReleaseFloor;
}

/** Decide whether a round can push while the hold precondition is unmet. */
export async function resolveUnobservedHold(
  pr: string,
  head: string,
  { required, apps, runs, latest, floor }: UnobservedHold,
): Promise<number> {
  // A conflicting pull request needs a push before its workflows can run.
  if (
    reportsConflict(await ghCall(["pr", "view", pr, "--json", "mergeable"]))
  ) {
    console.error("ci-hold: the PR conflicts with its base; pushing unheld");
    process.stdout.write("conflicting\n");
    return 0;
  }
  const released = latest?.event === "unlabeled";
  return waitOnUnobserved(
    pr,
    head,
    { required, apps, runs, ...(floor === undefined ? {} : { floor }) },
    released,
    (current) => requiredFailurePush(current, required, head, apps),
  );
}

/**
 * The unheld repair push a required check that already failed on `head`
 * permits, `null` when none has: `ensure` reads it before acquiring the
 * hold, whatever the other required checks show, and the waiting path reads
 * it after the cancelled-run recovery and the missing-run park.
 *
 * The failure may be a check run's failing conclusion or a commit status.
 * The statuses are read only when some required check has no run still
 * queued or running, since only then can one decide. A status read that
 * fails leaves the check runs' answer.
 */
export async function requiredFailurePush(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  apps: ReadonlyMap<string, readonly number[]> | undefined,
): Promise<number | null> {
  if (!(await failedOnHead(runs, required, head, apps))) return null;
  console.error(
    "ci-hold: a required check failed on this head; pushing the repair unheld",
  );
  process.stdout.write("required-check-failed\n");
  return 0;
}

async function failedOnHead(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  apps: ReadonlyMap<string, readonly number[]> | undefined,
): Promise<boolean> {
  if (requiredFailedOnHead(runs, [], required, head, apps)) return true;
  if (!statusCouldDecide(runs, required, head, apps)) return false;
  const statuses = await readCommitStatuses("{owner}", "{repo}", head);
  if (!statuses.ok) {
    console.error(
      `ci-hold: the head's commit statuses did not read (${statuses.failure.code}: ${statuses.failure.reason}); judging the check runs alone`,
    );
    return false;
  }
  return requiredFailedOnHead(runs, statuses.value, required, head, apps);
}

/** `ensure`'s exit code (and stdout outcome) for a head whose required checks are not all in. */
async function waitOnUnobserved(
  pr: string,
  head: string,
  {
    required,
    apps,
    runs,
    floor,
  }: Pick<UnobservedHold, "required" | "apps" | "runs" | "floor">,
  released: boolean,
  failureAllowsPush: (
    current: readonly CheckRunLite[],
  ) => Promise<number | null>,
): Promise<number> {
  let currentRuns = runs;
  const recovery = await recoverCancelledOnHead(
    pr,
    head,
    required,
    true,
    undefined,
    (latest) => {
      currentRuns = latest;
    },
  );
  if (recovery === "listing-cut-short")
    return listingStopExit(driverRuntime.stopListingPages);
  const stop = recoveryExit(recovery);
  if (stop !== null) return stop;
  // A required check with no run at all never completes: past the grace
  // from the head's push it parks for a person instead of waiting.
  const settled = isTimedOut(recovery) ? recovery.recovery : recovery;
  if (settled === "none") {
    const missing = await stopOnMissingRequiredRun(
      pr,
      head,
      required,
      currentRuns,
    );
    const push = await unobservedOutcome(
      missing,
      isTimedOut(recovery),
      currentRuns,
      failureAllowsPush,
    );
    if (push !== null) return push;
    // A required check whose runs that count are all completed skips never
    // completes either: no event starts a real run on this head.
    const skipped =
      missing === "none"
        ? await stopOnSkippedRequiredRun(pr, head, {
            required,
            runs: currentRuns,
            apps,
            floor,
            beforePush: true,
          })
        : "none";
    if (skipped === "parked") {
      process.stdout.write(`${SKIPPED_RUN_PARK_KEY}\n`);
      return DRIVE_EXIT.HITL_PARKED;
    }
    if (skipped === "workflow-change") {
      process.stdout.write("workflow-change\n");
      return 0;
    }
  }
  console.error(
    released
      ? "ci-hold: the required checks triggered by the latest unlabel have not completed on this head; refusing to re-add the hold yet"
      : "ci-hold: the initial required checks have not completed on this head; waiting before suppressing intermediate CI",
  );
  return 4;
}

async function unobservedOutcome(
  missing: MissingRunAnswer,
  timedOut: boolean,
  runs: readonly CheckRunLite[],
  failureAllowsPush: (
    current: readonly CheckRunLite[],
  ) => Promise<number | null>,
): Promise<number | null> {
  if (missing === "parked") {
    process.stdout.write(`${MISSING_RUN_PARK_KEY}\n`);
    return DRIVE_EXIT.HITL_PARKED;
  }
  if (missing === "workflow-change") {
    process.stdout.write("workflow-change\n");
    return 0;
  }
  if (timedOutEscape(timedOut, missing)) {
    process.stdout.write("timed-out\n");
    return 0;
  }
  return failureAllowsPush(runs);
}
