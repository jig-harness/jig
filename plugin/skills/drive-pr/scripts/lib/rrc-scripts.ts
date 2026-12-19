/**
 * Layer-1 in-process runners for leaf thread/summary enumerators and thread
 * mutations (`resolve-review-comments` scripts + `summary-findings.ts`).
 * Kept separate from higher-level `drive-pr` entry scripts to keep the module
 * dependency graph strictly acyclic.
 */
import { join, resolve } from "node:path";
import {
  type InProcessScriptOptions,
  runScriptInProcess,
} from "./in-process-runner.ts";
import type { RunResult } from "../../../../shared/drive/proc.ts";

const SCRIPTS_DIR = resolve(join(import.meta.dir, ".."));
const RRC_SCRIPTS_DIR = resolve(
  join(import.meta.dir, "..", "..", "..", "resolve-review-comments", "scripts"),
);

export function runResolveThread(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    join(RRC_SCRIPTS_DIR, "resolve-thread.ts"),
    async () =>
      (await import("../../../../shared/review-threads/resolve-thread.ts"))
        .executeResolveThread,
    args,
    opts,
  );
}

export function runUnresolveThread(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    join(RRC_SCRIPTS_DIR, "unresolve-thread.ts"),
    async () =>
      (await import("../../../../shared/review-threads/unresolve-thread.ts"))
        .executeUnresolveThread,
    args,
    opts,
  );
}

export function runListUnresolvedThreads(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    join(RRC_SCRIPTS_DIR, "list-unresolved-threads.ts"),
    async () =>
      (
        await import(
          "../../../../shared/review-threads/list-unresolved-threads.ts"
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
    join(SCRIPTS_DIR, "summary-findings.ts"),
    async () => (await import("../summary-findings.ts")).executeSummaryFindings,
    args,
    opts,
  );
}
