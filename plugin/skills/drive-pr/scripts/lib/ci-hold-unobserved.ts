/**
 * What `ci-hold.ts ensure` does while the checks the hold waits for have not
 * completed on the head: recover a cancelled run, park a required check no
 * workflow run ever reported, or tell the caller to wait.
 *
 * `ensure` prints the hold's outcome on stdout: `added`, `owned`, `adopted`,
 * or one of the outcomes that push unheld: `disabled`, `conflicting`,
 * `workflow-change` (a required check never ran on the head and the push
 * changes the workflows) and `timed-out` (a required check's job stopped at
 * its time limit) or `required-check-failed` (the push replaces a head on
 * which a required check run or commit status already failed). At exit 8 it
 * prints
 * `missing-required-run` when it parked a required check with no run on the
 * head past the grace, and nothing when the cancelled-run recovery parked
 * `cancelled-ci`.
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
import { ghCall } from "./proc.ts";
import { listingStopExit } from "./ci-proof.ts";
import { driverRuntime } from "./driver/runtime.ts";
import {
  stopOnMissingRequiredRun,
  type MissingRunAnswer,
} from "./missing-required-run-live.ts";
import { MISSING_RUN_PARK_KEY } from "./missing-required-run.ts";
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
}

/** Decide whether a round can push while the hold precondition is unmet. */
export async function resolveUnobservedHold(
  pr: string,
  head: string,
  { required, apps, runs, latest }: UnobservedHold,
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
  return waitOnUnobserved(pr, head, required, runs, released, (current) =>
    failedOnHead(current, required, head, apps),
  );
}

/**
 * Whether a required check already failed on `head`, by its check runs or,
 * when they show none, by its commit statuses. The statuses are read only
 * when some required check has no run still queued or running, since only
 * then can one decide. A status read that fails leaves the check runs'
 * answer.
 */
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
  required: readonly string[],
  runs: readonly CheckRunLite[],
  released: boolean,
  failureAllowsPush: (current: readonly CheckRunLite[]) => Promise<boolean>,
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
  failureAllowsPush: (current: readonly CheckRunLite[]) => Promise<boolean>,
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
  if (await failureAllowsPush(runs)) {
    console.error(
      "ci-hold: a required check failed on this head; pushing the repair unheld",
    );
    process.stdout.write("required-check-failed\n");
    return 0;
  }
  return null;
}
