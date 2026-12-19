/**
 * Layer-2 in-process runners for sibling `drive-pr` entry scripts that depend
 * on `lib/state/` or `lib/rrc-scripts.ts`, without importing `drive-status.ts`.
 */
import { join, resolve } from "node:path";
import {
  type InProcessScriptOptions,
  runScriptInProcess,
} from "./in-process-runner.ts";
import type { RunResult } from "../../../../shared/drive/proc.ts";

const SCRIPTS_DIR = resolve(join(import.meta.dir, ".."));

export function runLoopMetrics(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    join(SCRIPTS_DIR, "loop-metrics.ts"),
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
    join(SCRIPTS_DIR, "reconcile-replied-threads.ts"),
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
    join(SCRIPTS_DIR, "mark-ready.ts"),
    async () => (await import("../mark-ready.ts")).executeMarkReady,
    args,
    opts,
  );
}
