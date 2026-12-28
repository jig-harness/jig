/**
 * The reads the CI hold's stops for a required check without a run that
 * counts share (`missing-required-run-live.ts`,
 * `skipped-required-run-live.ts`): what the head's statuses, workflow runs and
 * check runs say now, and whether the commits about to be pushed change the
 * workflows.
 */
import {
  git,
  gitCallTimeoutSeconds,
} from "../../../../../../plugin/shared/drive/proc.ts";
import type { CommitStatus } from "../../../shared/ci-status.ts";
import type { CheckRunLite } from "./ci-hold.ts";
import { readCheckRuns } from "./ci-hold-state.ts";
import { readCommitStatuses } from "./status/evidence.ts";
import { readWorkflowRuns, type WorkflowRun } from "./status/workflow-runs.ts";

/** Where a repository keeps its GitHub Actions workflows. */
export const WORKFLOWS_DIR = ".github/workflows";

/** A git command's output, `null` after saying why it failed. */
export async function gitText(args: string[]): Promise<string | null> {
  const r = await git(args, {
    stderr: "pipe",
    timeoutSec: gitCallTimeoutSeconds(),
  });
  if (r.code === 0) return r.stdout;
  console.error(
    `ci-hold: git ${args[0]} exited ${r.code}: ${r.stderrTail.trim()}`,
  );
  return null;
}

/** Whether the commits from `head` to the local HEAD change a workflow file; `null` when the diff cannot be read. */
export async function changesWorkflows(head: string): Promise<boolean | null> {
  const out = await gitText([
    "diff",
    "--name-only",
    head,
    "HEAD",
    "--",
    WORKFLOWS_DIR,
  ]);
  return out === null ? null : out.trim() !== "";
}

type ReadOutcome =
  | { ok: true }
  | { ok: false; failure: { code: string; reason: string } };

/** Which of the head's reads failed, for the line that says the drive waits; `null` when all read. */
function unreadReason(
  statuses: ReadOutcome,
  workflowRuns: ReadOutcome,
  checkRuns: ReadOutcome,
): string | null {
  if (!statuses.ok)
    return `its commit statuses cannot be read (${statuses.failure.code}: ${statuses.failure.reason})`;
  if (!workflowRuns.ok)
    return `its workflow runs cannot be read (${workflowRuns.failure.code}: ${workflowRuns.failure.reason})`;
  if (!checkRuns.ok)
    return `its check runs cannot be read again (${checkRuns.failure.code}: ${checkRuns.failure.reason})`;
  return null;
}

/** What the head's reads say together, or which of them failed. */
export type HeadEvidence =
  | {
      ok: true;
      statuses: CommitStatus[];
      workflowRuns: WorkflowRun[];
      runs: CheckRunLite[];
    }
  | { ok: false; reason: string };

/**
 * The commit statuses, workflow runs and check runs on `head`. The check runs
 * are read after the workflow runs, so a job a finished workflow run created
 * is in them.
 */
export async function readHeadEvidence(head: string): Promise<HeadEvidence> {
  const [statuses, workflowRuns] = await Promise.all([
    readCommitStatuses("{owner}", "{repo}", head),
    readWorkflowRuns("{owner}", "{repo}", head),
  ]);
  const checkRuns = await readCheckRuns(head);
  if (!statuses.ok || !workflowRuns.ok || !checkRuns.ok)
    return {
      ok: false,
      reason:
        unreadReason(statuses, workflowRuns, checkRuns) ??
        "its evidence cannot be read",
    };
  return {
    ok: true,
    statuses: statuses.value,
    workflowRuns: workflowRuns.value,
    runs: checkRuns.value,
  };
}
