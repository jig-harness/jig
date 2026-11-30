import { currentIso } from "../../shared/time.ts";
import { settleUnreported } from "./end-report.ts";
import { recordExit } from "./launches.ts";
import {
  keepStewardRuntime,
  releaseStewardRuntime,
} from "./steward-runtime.ts";
import type { LaunchRecord } from "./launches.ts";

/** Launches whose process tree could not be shown to have ended. */
/** Marked in memory before recording, since recording can throw. */
export const uncertainRuns = new Set<string>();

/**
 * Run a steward stage over a retained copy of the plugin. A copy that cannot
 * be kept ends the stage unreported with code 2. A tree not shown to have
 * ended (`uncertainRuns` holds the launch id) may still read its copy, so the copy
 * stays and the next pass's reclaim removes it once its owner is gone and it
 * is old.
 */
export async function runStewardStage(
  id: string,
  record: LaunchRecord,
  endClaim: (id: string) => Promise<void>,
  run: (runtime: string) => Promise<number>,
): Promise<number> {
  const runtime = keepStewardRuntime();
  if (!runtime.ok) {
    const { reason } = runtime.failure;
    console.error(reason);
    settleUnreported(record, { code: 2, signal: null, output: reason }, null);
    recordExit(id, {
      at: currentIso(),
      code: 2,
      signal: null,
      context: reason,
    });
    await endClaim(id);
    return 2;
  }
  try {
    return await run(runtime.value);
  } finally {
    if (!uncertainRuns.delete(id)) releaseStewardRuntime(runtime.value);
  }
}
