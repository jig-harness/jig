/**
 * The final CI wait's zero-run check, cancelled by a lock takeover: the
 * heartbeat's `noteTakeover` aborts `quotaSleepAbort` while the check runs,
 * so a driver that lost its lock neither waits a slow forge read out nor
 * parks on its answer. Renewal of the driver locks and the park mutation
 * share one SQLite write transaction, so takeover cannot separate them.
 */
import { basename } from "node:path";
import { ciPolicy } from "../../../../../../../plugin/shared/drive/ci-policy.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { parkZeroWorkflowRuns } from "../missing-required-run-live.ts";
import { type DriveDb, dbPathFor } from "../state/db.ts";
import { renewLockRow } from "../state/lock.ts";
import { noteTakeover } from "./lifecycle.ts";
import type { DriveLock } from "./locks.ts";
import { driverRuntime } from "./runtime.ts";

class ParkOwnershipUnverified extends Error {
  readonly lost: DriveLock | undefined;

  constructor(lost?: DriveLock) {
    super("could not confirm the driver's ownership of the CI park");
    this.lost = lost;
  }
}

function renewParkLock(drive: DriveDb, lock: DriveLock): void {
  if (
    lock.nonce === undefined ||
    dbPathFor(lock.stateDir) !== drive.path ||
    basename(lock.stateDir) !== drive.clone
  )
    throw new ParkOwnershipUnverified();
  let renewed: boolean;
  try {
    renewed = renewLockRow(drive, lock.name, lock.nonce);
  } catch (error) {
    swallow(
      error,
      "could not renew the driver lock before changing the CI park",
    );
    throw new ParkOwnershipUnverified();
  }
  if (!renewed) throw new ParkOwnershipUnverified(lock);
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
      fence: (drive) => {
        if (driverRuntime.compromised !== "" || abort.signal.aborted)
          throw new ParkOwnershipUnverified();
        for (const lock of held) renewParkLock(drive, lock);
      },
    });
  } catch (err) {
    if (err instanceof ParkOwnershipUnverified) {
      if (err.lost !== undefined) noteTakeover(err.lost);
      return "none";
    }
    throw err;
  } finally {
    driverRuntime.quotaSleepAbort = null;
  }
}
