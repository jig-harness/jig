/**
 * A label write or a transition to ready for review can start workflows.
 * With `cancel-in-progress`, those runs can cancel each other and runs
 * already in flight on the head.
 *
 * The workflow runs API does not identify the pull request action that
 * started a run. Recovery uses creation within {@link LABEL_RUN_WINDOW_MS}
 * of a matching timeline event as evidence. An unrelated first attempt
 * created in that window can also qualify for one re-run outside the budget.
 */
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import type { WorkflowRun } from "./status/workflow-runs.ts";

/** How long after a triggering event the forge creates the runs it starts. */
const LABEL_RUN_WINDOW_MS = 30_000;

/**
 * Wait past the creation window and the forge's one-second timestamp
 * precision before requesting a re-run.
 */
export const LABEL_SETTLE_MS = LABEL_RUN_WINDOW_MS + 1_000;

/**
 * Timeline times for label writes and, when requested by cancellation
 * recovery, transitions to ready for review. The CI hold's own label is
 * excluded because its runs are the hold's to settle.
 */
export function labelWriteTimes(
  events: readonly unknown[],
  holdLabel: string | null,
  { includeReady = false }: { includeReady?: boolean } = {},
): number[] {
  const times: number[] = [];
  for (const value of events) {
    if (typeof value !== "object" || value === null) continue;
    const event = value as Record<string, unknown>;
    if (
      !isLabelWrite(event, holdLabel) &&
      !(includeReady && event.event === "ready_for_review")
    )
      continue;
    if (typeof event.created_at !== "string") continue;
    const at = parseMs(event.created_at);
    if (Number.isFinite(at)) times.push(at);
  }
  return times;
}

/** Whether the event changed a label other than the CI hold. */
function isLabelWrite(
  event: Record<string, unknown>,
  holdLabel: string | null,
): boolean {
  if (event.event !== "labeled" && event.event !== "unlabeled") return false;
  const label = event.label as Record<string, unknown> | null | undefined;
  return typeof label?.name === "string" && label.name !== holdLabel;
}

/** Whether `time` falls within the window after a triggering write. */
function afterWrite(time: number, writes: readonly number[]): boolean {
  return (
    Number.isFinite(time) &&
    writes.some((at) => time >= at && time - at <= LABEL_RUN_WINDOW_MS)
  );
}

/**
 * Whether the forge created the run after a matching event. Its creation
 * time stays the same across attempts.
 */
export function labelStarted(
  run: Pick<WorkflowRun, "createdAt">,
  writes: readonly number[],
): boolean {
  return afterWrite(parseMs(run.createdAt), writes);
}

/**
 * A write can account for the first attempt of a run it started and another
 * run of the same workflow whose latest attempt was in flight at that
 * creation time. A run with no end time cannot establish that overlap.
 */
export function labelCancelledRuns(
  orphaned: readonly WorkflowRun[],
  runs: readonly WorkflowRun[],
  writes: readonly number[],
): WorkflowRun[] {
  const started = runs.filter((run) => labelStarted(run, writes));
  return orphaned.filter((run) =>
    started.some(
      (trigger) =>
        trigger.workflowId === run.workflowId &&
        // Only the first attempt is the one the write started; a later attempt
        // was requested afterwards. Any other run is a victim only when the
        // triggering run arrived while it was in flight.
        (trigger.id === run.id
          ? run.attempt === 1
          : inFlightAt(run, parseMs(trigger.createdAt))),
    ),
  );
}

function inFlightAt(run: WorkflowRun, at: number): boolean {
  return (
    run.updatedAt !== undefined &&
    at >= parseMs(run.startedAt) &&
    parseMs(run.updatedAt) >= at
  );
}

/** What a label-caused re-run is claimed under: the run and the attempt it re-runs. */
export function labelRerunKey(
  run: Pick<WorkflowRun, "id" | "attempt">,
): string {
  return `${run.id}:${run.attempt}`;
}
