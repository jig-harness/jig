/**
 * Layer-2 in-process runners for sibling `drive-pr` entry scripts that depend
 * on `lib/state/` or `lib/rrc-scripts.ts`, without importing `drive-status.ts`.
 */
import { driveScript } from "./scripts.ts";
import {
  type InProcessScriptOptions,
  runScriptInProcess,
} from "./in-process-runner.ts";
import type { RunResult } from "../../../../../../plugin/shared/drive/proc.ts";

export function runLoopMetrics(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    driveScript("loop-metrics"),
    async () => (await import("../loop-metrics.ts")).executeLoopMetrics,
    args,
    opts,
  );
}

export function runReconcileRepliedThreads(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    driveScript("reconcile-replied-threads"),
    async () =>
      (await import("../reconcile-replied-threads.ts"))
        .executeReconcileRepliedThreads,
    args,
    opts,
  );
}

export function runMarkReady(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    driveScript("mark-ready"),
    async () => (await import("../mark-ready.ts")).executeMarkReady,
    args,
    opts,
  );
}
