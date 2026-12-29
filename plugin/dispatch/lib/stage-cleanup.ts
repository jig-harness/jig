/** Driver locks survive uncertain cleanup; a normal child exit alone is not its completion witness. */
import { thisHost } from "../../shared/liveness.ts";
import { swallow } from "../../shared/errors.ts";
import { peekResolvedStateDir } from "../../skills/drive-pr/scripts/lib/state/store.ts";
import {
  claimOf,
  prLockName,
} from "../../skills/drive-pr/scripts/lib/driver/locks.ts";
import { pendingPassOf } from "../../skills/drive-pr/scripts/lib/driver/pending-pass-record.ts";
import { driveDb } from "../../skills/drive-pr/scripts/lib/state/db.ts";
import {
  type LockRow,
  readLockRow,
} from "../../skills/drive-pr/scripts/lib/state/lock.ts";
import {
  LIVENESS_READ_FAILED,
  readProbeStop,
} from "../../skills/drive-pr/scripts/lib/status/probe-stop.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { readDriverRecord } from "../../skills/drive-pr/scripts/lib/ledger-stop.ts";
import { isDrive, type LaunchRecord } from "./launches.ts";
import { readStageClaim } from "./launch-supervision.ts";
import type { Ran } from "./run-stage.ts";

/** Externally interrupted drivers cannot certify the detached pass groups they manage. */
export async function driverCleanupUncertain(
  record: LaunchRecord,
  ran: Ran,
): Promise<boolean> {
  if (!isDrive(record)) return false;
  if (interruptedDriver(ran)) return true;
  try {
    const stateDir = await peekResolvedStateDir();
    if (stateDir === null || record.pr === null) return false;
    const driver = readDriverRecord(stateDir, String(record.pr));
    const row = readLockRow(driveDb(stateDir), prLockName(String(record.pr)));
    const lock = row === null ? null : claimOf(row);
    const child = readStageClaim(record.id, record.token)?.supervision?.child;
    const host = child ?? thisHost();
    const pid = child?.pid ?? ran.pid;
    const ownLock = matchesDriver(lock, host, pid, child?.start);
    if (ownLock && row !== null && isRecordedPassReadStop(ran, row))
      return false;
    if (
      driver !== null &&
      driver.released !== true &&
      driver.pid === pid &&
      driver.host === host.host
    )
      return true;
    return ownLock;
  } catch (error) {
    swallow(error, "the driver's cleanup witness could not be read");
    return true;
  }
}

function interruptedDriver(ran: Ran): boolean {
  return (
    ran.interrupted === true || ran.signal !== null || (ran.code ?? 0) >= 128
  );
}

function matchesDriver(
  lock: ReturnType<typeof claimOf> | null,
  host: { hostId: string; bootId: string },
  pid: number | undefined,
  start: string | undefined,
): boolean {
  return (
    lock !== null &&
    lock.pid === pid &&
    lock.hostId === host.hostId &&
    lock.bootId === host.bootId &&
    (start === undefined || lock.start === "" || lock.start === start)
  );
}

/** A deliberate liveness stop can publish its exit while its locks still guard the pass. */
function isRecordedPassReadStop(ran: Ran, row: LockRow): boolean {
  if (ran.code !== DRIVE_EXIT.INDETERMINATE) return false;
  const probe = readProbeStop(ran.output ?? "");
  if (
    probe?.code !== ran.code ||
    probe.state !== LIVENESS_READ_FAILED ||
    probe.failure !== "read"
  )
    return false;
  // Both locks were recorded together, so they still guard re-entry.
  const retained = pendingPassOf(row);
  return retained !== null && retained !== "unreadable";
}
