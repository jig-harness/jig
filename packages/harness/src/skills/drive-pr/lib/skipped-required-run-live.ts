/**
 * The live stop for a required check whose runs on the head are all
 * completed skips (`skipped-required-run.ts`): name the check, its newest
 * skipped run and the event behind it, and park the drive for a person.
 * Before it parks it reads the head's commit statuses, its workflow runs and
 * then its check runs again: a workflow run still to finish may yet report
 * the check, a required check that failed is the drive's to repair, and
 * evidence that did not read parks nothing.
 */
import { type CheckRunLite, requiredFailedOnHead } from "./ci-hold.ts";
import type { CiPolicy } from "../../../../../../plugin/shared/drive/ci-policy.ts";
import { readCheckRuns, readCiState, readPrSnapshot } from "./ci-hold-state.ts";
import {
  changesWorkflows,
  readHeadEvidence,
  WORKFLOWS_DIR,
} from "./required-run-reads.ts";
import {
  afterRelease,
  describeSkipped,
  type ReleaseFloor,
  SKIPPED_RUN_PARK_KEY,
  type SkippedOnlyCheck,
  skippedOnlyRequired,
  skippedRunDecision,
  WORKFLOW_CONVENTION_LINT,
} from "./skipped-required-run.ts";
import { clearParkedFinding, parkFinding } from "./state/park-finding.ts";
import type { StateWriteFence } from "./state/store.ts";

/**
 * What the check found: `none` with only skips, `wait` for a run that may
 * yet come or a failure to repair, `parked` for a person, or
 * `workflow-change` when the commits about to be pushed change the
 * workflows, so the push itself may bring a real run.
 */
export type SkippedRunAnswer = "none" | "wait" | "parked" | "workflow-change";

/**
 * What stops a park its caller no longer owns: `signal` ends the check, and
 * one ended parks nothing and waits. The fence runs in the transaction that
 * writes or clears the park, and throws to stop that change.
 */
export interface ParkGuard {
  signal?: AbortSignal;
  fence?: StateWriteFence;
}

interface SkippedRunInput {
  required: readonly string[];
  /** The head's check runs, already read. */
  runs: readonly CheckRunLite[];
  apps?: ReadonlyMap<string, readonly number[]> | undefined;
  /** After a release, the runs that count. */
  floor?: ReleaseFloor | undefined;
  /** Whether the caller is about to push local commits that could repair the workflow. */
  beforePush: boolean;
}

function waiting(reason: string): "wait" {
  console.error(
    `ci-hold: a required check has only skipped runs on this head, and ${reason}; not parking, waiting`,
  );
  return "wait";
}

/**
 * The checks still only skipped by a fresh reading, each named with the event
 * behind its newest skip; `wait` while the head's evidence does not settle it.
 */
async function confirmSkipped(
  head: string,
  { required, apps, floor, beforePush }: SkippedRunInput,
): Promise<string[] | "wait"> {
  const evidence = await readHeadEvidence(head);
  if (!evidence.ok) return waiting(evidence.reason);
  const { runs, statuses, workflowRuns } = evidence;
  if (workflowRuns.some((run) => run.status !== "completed"))
    return waiting(
      "a workflow run on the head has not finished and may report it",
    );
  // A held failure can justify replacing the head, but cannot veto the
  // final-CI stop. Only post-release check runs are evidence of final CI.
  const failureRuns =
    !beforePush && floor !== undefined
      ? runs.filter((run) => afterRelease(run, floor))
      : runs;
  if (requiredFailedOnHead(failureRuns, statuses, required, head, apps))
    return waiting("a required check failed there, which a repair answers");
  const eventOf = ({ suiteId }: SkippedOnlyCheck): string | null =>
    suiteId === null
      ? null
      : (workflowRuns.find((r) => r.checkSuiteId === suiteId)?.event ?? null);
  return skippedOnlyRequired(runs, required, head, apps, floor).map((s) =>
    describeSkipped(s, eventOf(s)),
  );
}

/**
 * Park `skipped-required-run` when a required check's runs on `head` that
 * count (all of them, or those after the release `floor`) are all completed
 * skips and a fresh reading confirms no run is still to come; `none` when
 * they are not, clearing an earlier park of it.
 */
export async function stopOnSkippedRequiredRun(
  pr: string,
  head: string,
  input: SkippedRunInput,
  guard: ParkGuard = {},
): Promise<SkippedRunAnswer> {
  const { signal } = guard;
  const { required, runs, apps, floor, beforePush } = input;
  const named =
    skippedOnlyRequired(runs, required, head, apps, floor).length === 0
      ? []
      : await confirmSkipped(head, input);
  if (named === "wait" || signal?.aborted) return "wait";
  if (named.length === 0) {
    await clearParkedFinding(pr, SKIPPED_RUN_PARK_KEY, guard.fence);
    return "none";
  }
  if (beforePush) {
    const changes = await changesWorkflows(head);
    if (changes === null)
      return waiting(
        `whether the commits about to be pushed change ${WORKFLOWS_DIR} cannot be read`,
      );
    if (changes) {
      console.error(
        `ci-hold: required check(s) ${named.join(", ")} have only skipped runs on this head, and the commits about to be pushed change ${WORKFLOWS_DIR}; pushing unheld so the change can start a real run`,
      );
      return "workflow-change";
    }
  }
  const live = await readPrSnapshot(pr, null);
  if (signal?.aborted) return "wait";
  if (!live.ok || live.value.state !== "OPEN" || live.value.head !== head)
    return waiting(
      "the pull request's head or state changed or cannot be read",
    );
  console.error(
    `ci-hold: required check(s) ${named.join(", ")} have only skipped runs on this head${floor === undefined ? "" : " since the hold's release"} and nothing newer queued or running, so no run will come; a workflow's other-label handling needs M13's mirror run or a real run (see ${WORKFLOW_CONVENTION_LINT}); parking ${SKIPPED_RUN_PARK_KEY} for a person`,
  );
  await parkFinding(
    pr,
    SKIPPED_RUN_PARK_KEY,
    skippedRunDecision(head, named),
    guard,
  );
  return "parked";
}

/**
 * In the final-CI wait after the hold's release on `head`: park
 * `skipped-required-run` when a required check's runs since the release are
 * all completed skips. Any other answer lets the wait go on: the hold was
 * not released on this head, the evidence does not read, a workflow run is
 * still to finish, or a required check failed there, by a check run or a
 * commit status, which the final-CI wait repairs. `guard` as for
 * `stopOnSkippedRequiredRun`.
 */
export async function parkSkippedAfterRelease(
  pr: string,
  head: string,
  policy: CiPolicy,
  guard: ParkGuard = {},
): Promise<SkippedRunAnswer> {
  const state = await readCiState(pr);
  if (state?.phase !== "released" || state.head !== head) return "none";
  const runs = await readCheckRuns(head);
  if (!runs.ok || guard.signal?.aborted) return "wait";
  return stopOnSkippedRequiredRun(
    pr,
    head,
    {
      required: policy.requiredChecks,
      runs: runs.value,
      apps: policy.requiredApps,
      floor: {
        after: state.createdAt,
        watermark: state.checkRunWatermark,
        strictAfter: state.source === "external",
      },
      beforePush: false,
    },
    guard,
  );
}
