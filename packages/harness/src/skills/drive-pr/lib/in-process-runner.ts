/**
 * Shared runner for executing sibling skill scripts in-process with lazy
 * dynamic imports, isolated stdout/stderr/deadline scopes, isolated
 * forge-limit tracking, and subprocess fallback on explicit `scriptPath`
 * overrides.
 */
import { scriptArgv } from "./scripts.ts";
import { resolve } from "node:path";
import { withIsolatedForgeLimit } from "../../../../../../plugin/shared/outbound/forge-limit-seen.ts";
import {
  type InProcessCliOptions,
  runCliInProcess,
} from "../../../../../../plugin/shared/drive/cli.ts";
import {
  type RunResult,
  run,
} from "../../../../../../plugin/shared/drive/proc.ts";

export interface InProcessScriptOptions extends InProcessCliOptions {
  scriptPath?: string;
}

/** Runs the script in this process, or `scriptPath` as its own when that names another file than `defaultPath`. */
export async function runScriptInProcess(
  defaultPath: string | null,
  load: () => Promise<(argv: readonly string[]) => Promise<number>>,
  args: string[],
  opts: InProcessScriptOptions = {},
): Promise<RunResult> {
  if (
    opts.scriptPath !== undefined &&
    resolve(opts.scriptPath) !== defaultPath
  ) {
    return run(scriptArgv(opts.scriptPath, args), {
      stderr: opts.stderr ?? "pipe",
      ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
      ...(opts.timeoutSec === undefined ? {} : { timeoutSec: opts.timeoutSec }),
    });
  }
  const exec = await load();
  return runCliInProcess(() => withIsolatedForgeLimit(() => exec(args)), {
    stderr: opts.stderr ?? "pipe",
    ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
    ...(opts.timeoutSec === undefined ? {} : { timeoutSec: opts.timeoutSec }),
  });
}
