/**
 * The final CI wait's zero-run check, cancelled by a lock takeover: the
 * heartbeat's `noteTakeover` aborts `quotaSleepAbort` while the check runs,
 * so a driver that lost its lock neither waits a slow forge read out nor
 * parks on its answer. Either park it writes (`skipped-required-run` or the
 * zero-run one) is fenced inside the drive state's lock: each held lock is
 * renewed there, and a takeover found then, or noted at any point before,
 * stops the write.
 */
import { ciPolicy } from "../../../../../../../plugin/shared/drive/ci-policy.ts";
import { parkZeroWorkflowRuns } from "../missing-required-run-live.ts";
import { touchLock } from "./lifecycle.ts";
import type { DriveLock } from "./locks.ts";
import { driverRuntime } from "./runtime.ts";

/** Thrown inside the state's lock when the drive passed to another driver; the park is not written. */
class TakenOver extends Error {
  constructor() {
    super("the drive's lock was recovered by another driver");
  }
}

export async function zeroRunWitness(
  pr: string,
  head: string,
  observedAt: number,
  held: readonly DriveLock[],
): ReturnType<typeof parkZeroWorkflowRuns> {
  const policy = await ciPolicy(pr);
  const abort = new AbortController();
  driverRuntime.quotaSleepAbort = abort;
  try {
    // A takeover noted before the controller stood has nothing to abort.
    if (driverRuntime.compromised !== "") abort.abort();
    return await parkZeroWorkflowRuns(pr, head, policy, observedAt, {
      signal: abort.signal,
      fence: async () => {
        // A renewal that finds the lock another driver's notes the takeover.
        for (const lock of held) touchLock(lock);
        if (driverRuntime.compromised !== "" || abort.signal.aborted)
          throw new TakenOver();
      },
    });
  } catch (err) {
    if (err instanceof TakenOver) return "none";
    throw err;
  } finally {
    driverRuntime.quotaSleepAbort = null;
  }
}
