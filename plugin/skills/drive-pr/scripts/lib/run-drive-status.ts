/**
 * Layer-3 in-process runner for `drive-status.ts`, imported only by top-level
 * orchestration callers (`finish-round.ts` and `lib/driver/*`) so
 * `drive-status.ts` itself stays acyclic.
 */
import { join, resolve } from "node:path";
import {
  type InProcessScriptOptions,
  runScriptInProcess,
} from "./in-process-runner.ts";
import type { RunResult } from "../../../../shared/drive/proc.ts";

const DRIVE_STATUS_PATH = resolve(
  join(import.meta.dir, "..", "drive-status.ts"),
);

export function runDriveStatus(
  args: string[],
  opts?: InProcessScriptOptions,
): Promise<RunResult> {
  return runScriptInProcess(
    DRIVE_STATUS_PATH,
    async () => (await import("../drive-status.ts")).executeDriveStatus,
    args,
    opts,
  );
}
