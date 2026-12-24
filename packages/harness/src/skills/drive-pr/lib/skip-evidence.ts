/**
 * Evidence that withholds skip-replacement for cancelled jobs: runner timeouts
 * (or unreadable annotations that cannot rule one out) and runs cancelled after
 * a standing recovery request.
 */
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { laterCancelledSuiteIds } from "./cancelled-recovery.ts";
import { readCancellation } from "./cancelled-recovery-state.ts";
import {
  type AnnotatedJobEvidence,
  skipKeptTimeoutIds,
} from "./job-timeout.ts";
import {
  skipRetiredCancelledJobs,
  type WithoutSupersededOptions,
  type WorkflowRun,
} from "./status/workflow-runs.ts";

/**
 * Options for `withoutSuperseded` preserving any cancelled job that a
 * successful successor's skip would otherwise retire when timeout evidence (or
 * unreadable annotations) or an unanswered post-request cancellation holds it.
 * Spends no forge call or state read when no skip would retire a cancellation.
 */
export async function skipPreservedOptions(
  jobs: readonly AnnotatedJobEvidence[],
  workflowRuns: readonly WorkflowRun[] | null,
  context: {
    owner?: string;
    repo?: string;
    pr?: string | undefined;
    head?: string;
  } = {},
): Promise<WithoutSupersededOptions | undefined> {
  if (workflowRuns === null) return undefined;
  if (skipRetiredCancelledJobs(jobs, workflowRuns).length === 0)
    return undefined;
  const recovery = await recoverySkipOptions(workflowRuns, context);
  if (recovery.allowSkipReplacement === false) return recovery;
  const keepOnSkip = await skipKeptTimeoutIds(jobs, workflowRuns, context);
  return { ...recovery, keepOnSkip };
}

async function recoverySkipOptions(
  workflowRuns: readonly WorkflowRun[],
  { pr, head }: { pr?: string | undefined; head?: string },
): Promise<WithoutSupersededOptions> {
  if (pr === undefined || head === undefined) return {};
  try {
    const record = await readCancellation(pr, head);
    return { keepSuitesOnSkip: laterCancelledSuiteIds(workflowRuns, record) };
  } catch (err) {
    swallow(
      err,
      "cancelled-CI recovery state is unavailable when evaluating skip replacement",
    );
    return { allowSkipReplacement: false };
  }
}
