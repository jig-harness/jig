/**
 * The live stop for a required check whose runs on the head are all
 * completed skips (`skipped-required-run.ts`): name the check, its newest
 * skipped run and the event behind it, and park the drive for a person. The
 * head's workflow runs are read only to name the event; a failed read names
 * it unknown.
 */
import { type CheckRunLite, requiredFailedOnHead } from "./ci-hold.ts";
import type { CiPolicy } from "../../../../../../plugin/shared/drive/ci-policy.ts";
import { readCheckRuns, readCiState, readPrSnapshot } from "./ci-hold-state.ts";
import {
  describeSkipped,
  type ReleaseFloor,
  SKIPPED_RUN_PARK_KEY,
  skippedOnlyRequired,
  skippedRunDecision,
  WORKFLOW_CONVENTION_LINT,
} from "./skipped-required-run.ts";
import { clearParkedFinding, parkFinding } from "./state/park-finding.ts";
import { readWorkflowRuns } from "./status/workflow-runs.ts";

/**
 * Park `skipped-required-run` when a required check's runs on `head` that
 * count (all of them, or those after the release `floor`) are all completed
 * skips; `none` otherwise, clearing an earlier park of it.
 */
export async function stopOnSkippedRequiredRun(
  pr: string,
  head: string,
  required: readonly string[],
  runs: readonly CheckRunLite[],
  apps?: ReadonlyMap<string, readonly number[]>,
  floor?: ReleaseFloor,
): Promise<"none" | "parked"> {
  const skipped = skippedOnlyRequired(runs, required, head, apps, floor);
  if (skipped.length === 0) {
    await clearParkedFinding(pr, SKIPPED_RUN_PARK_KEY);
    return "none";
  }
  const workflowRuns = await readWorkflowRuns("{owner}", "{repo}", head);
  if (!workflowRuns.ok)
    console.error(
      `ci-hold: the head's workflow runs did not read (${workflowRuns.failure.code}: ${workflowRuns.failure.reason}); naming the skipped run's event unknown`,
    );
  const eventOf = (suiteId: number | null): string | null =>
    !workflowRuns.ok || suiteId === null
      ? null
      : (workflowRuns.value.find((r) => r.checkSuiteId === suiteId)?.event ??
        null);
  const named = skipped.map((s) => describeSkipped(s, eventOf(s.suiteId)));
  const live = await readPrSnapshot(pr, null);
  if (!live.ok || live.value.state !== "OPEN" || live.value.head !== head) {
    console.error(
      "ci-hold: the pull request's head or state changed or cannot be read while the skipped check was examined; not parking, waiting",
    );
    return "none";
  }
  console.error(
    `ci-hold: required check(s) ${named.join(", ")} have only skipped runs on this head${floor === undefined ? "" : " since the hold's release"} and nothing newer queued or running, so no run will come; a workflow's other-label handling needs M13's mirror run or a real run (see ${WORKFLOW_CONVENTION_LINT}); parking ${SKIPPED_RUN_PARK_KEY} for a person`,
  );
  await parkFinding(pr, SKIPPED_RUN_PARK_KEY, skippedRunDecision(head, named));
  return "parked";
}

/**
 * In the final-CI wait after the hold's release on `head`: park
 * `skipped-required-run` when a required check's runs since the release are
 * all completed skips. `none` when the hold was not released on this head,
 * the check runs do not read, or another required check already failed
 * there, which the final-CI wait repairs; the wait goes on then.
 */
export async function parkSkippedAfterRelease(
  pr: string,
  head: string,
  policy: CiPolicy,
): Promise<"none" | "parked"> {
  const state = await readCiState(pr);
  if (state?.phase !== "released" || state.head !== head) return "none";
  const runs = await readCheckRuns(head);
  if (!runs.ok) return "none";
  const { requiredChecks: required, requiredApps: apps } = policy;
  if (requiredFailedOnHead(runs.value, [], required, head, apps)) return "none";
  return stopOnSkippedRequiredRun(pr, head, required, runs.value, apps, {
    after: state.createdAt,
    watermark: state.checkRunWatermark,
    strictAfter: state.source === "external",
  });
}
