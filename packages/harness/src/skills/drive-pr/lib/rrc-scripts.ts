/**
 * Layer-1 in-process runners for leaf thread/summary enumerators and thread
 * mutations (what the `resolve-review-comments` scripts of those names run,
 * from `shared/review-threads/`, + `summary-findings.ts`).
 * Kept separate from higher-level `drive-pr` entry scripts to keep the module
 * dependency graph strictly acyclic.
 */
import { driveScript, skillScript } from "./scripts.ts";
import {
  type InProcessScriptOptions,
  runScriptInProcess,
} from "./in-process-runner.ts";
import type { RunResult } from "../../../../../../plugin/shared/drive/proc.ts";

export function runResolveThread(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    skillScript("resolve-review-comments", "resolve-thread"),
    async () =>
      (
        await import(
          "../../../../../../plugin/shared/review-threads/resolve-thread.ts"
        )
      ).executeResolveThread,
    args,
    opts,
  );
}

export function runUnresolveThread(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    skillScript("resolve-review-comments", "unresolve-thread"),
    async () =>
      (
        await import(
          "../../../../../../plugin/shared/review-threads/unresolve-thread.ts"
        )
      ).executeUnresolveThread,
    args,
    opts,
  );
}

export function runListUnresolvedThreads(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    skillScript("resolve-review-comments", "list-unresolved-threads"),
    async () =>
      (
        await import(
          "../../../../../../plugin/shared/review-threads/list-unresolved-threads.ts"
        )
      ).executeListUnresolvedThreads,
    args,
    opts,
  );
}

export function runSummaryFindings(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    driveScript("summary-findings"),
    async () => (await import("../summary-findings.ts")).executeSummaryFindings,
    args,
    opts,
  );
}
