/**
 * The final CI wait's zero-run check, cancelled by a lock takeover: the
 * heartbeat's `noteTakeover` aborts `quotaSleepAbort` while the check reads
 * the base branch's labels setting, so a driver that lost its lock neither
 * waits a slow forge read out nor parks on its answer.
 */
import { ciPolicy } from "../../../../../../../plugin/shared/drive/ci-policy.ts";
import { parkZeroWorkflowRuns } from "../missing-required-run-live.ts";
import { driverRuntime } from "./runtime.ts";

export async function zeroRunWitness(
  pr: string,
  head: string,
  observedAt: number,
): ReturnType<typeof parkZeroWorkflowRuns> {
  const policy = await ciPolicy(pr);
  const abort = new AbortController();
  driverRuntime.quotaSleepAbort = abort;
  try {
    // A takeover noted before the controller stood has nothing to abort.
    if (driverRuntime.compromised !== "") abort.abort();
    return await parkZeroWorkflowRuns(
      pr,
      head,
      policy,
      observedAt,
      abort.signal,
    );
  } finally {
    driverRuntime.quotaSleepAbort = null;
  }
}
