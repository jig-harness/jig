/** A person's stop of a drive that holds no lock: recorded on the retained acquisition before the ledger settles. */
import {
  readDriverRecord,
  recoverIdleStop,
  settleStop,
} from "./ledger-stop.ts";
import { RUNNING } from "./driver/pending-pass-record.ts";
import { type LockRow, readLock, recheckPendingPass } from "./lock-listing.ts";
import {
  markIdlePersonStop,
  restoreIdlePersonStop,
} from "./state/person-stop.ts";

/** A stopped scan is rechecked by the next drive, rather than signalled. */
export async function retainedStopMessage(
  row: LockRow,
): Promise<string | null> {
  if (row.state !== "stale" || row.pendingPass === undefined) return null;
  const pending = await recheckPendingPass(row);
  if (pending?.reason === RUNNING && pending.fault === null) return null;
  return pending?.fault === null
    ? `PR #${row.key}'s driver already stopped and the retained pass now reads clear. Re-arm it to recover the locks.`
    : `PR #${row.key}'s driver already stopped, and its pass is not witnessed gone: ${pending?.fault ?? row.pendingPass.reason}. Recheck the processes on the original host and re-arm once the scan is clear.`;
}

/**
 * Settle the stop of a driver that has just ended, and say so when it kept
 * its locks: its command and the processes it was seen with are gone, but the
 * next start refuses until the pass it could not witness is.
 */
export async function settleEndedStop(
  stateDir: string,
  pr: string,
  row: LockRow,
  witnessed: boolean,
): Promise<void> {
  await settleStop(stateDir, pr, row, witnessed);
  const kept = await retainedStopMessage(readLock(stateDir, "pr", pr));
  if (kept !== null) console.log(kept);
}

/**
 * Record the person's stop on the idle acquisition, so a stop whose first
 * attempt was refused still reads as theirs. The acquisition it read, checked
 * and marked is returned with the result, so the settlement binds to that one
 * and never to a second read. `exit` is the code that ends the stop (3:
 * another acquisition than the one expected; 1: the stop is not on the
 * ledger), or null once it is recorded or there is nothing to record.
 */
function markIdleStop(
  stateDir: string,
  pr: string,
  expectStarted: string,
  reason: string,
): { exit: number | null; acquired: string | undefined } {
  const idle = readDriverRecord(stateDir, pr);
  if (idle === null) return { exit: null, acquired: undefined };
  if (expectStarted !== "" && idle.started !== expectStarted) {
    console.log(
      `PR #${pr}'s retained driver record is another acquisition (started ${idle.started}, expected ${expectStarted}) — not stopping it.`,
    );
    return { exit: 3, acquired: idle.started };
  }
  const acquired = idle.started;
  if (idle.personStop !== undefined) return { exit: null, acquired };
  if (markIdlePersonStop(stateDir, pr, acquired, reason)) {
    return { exit: null, acquired };
  }
  return { exit: afterRacedMark(stateDir, pr, idle, reason), acquired };
}

/** The mark found no record to update: another recovery or acquisition got there first. */
function afterRacedMark(
  stateDir: string,
  pr: string,
  idle: { worktree: string; started: string; pid: number; host: string },
  reason: string,
): number | null {
  const now = readDriverRecord(stateDir, pr);
  if (now === null) {
    // A concurrent recovery published an ordinary stop and deleted the record first. The acquisition is restored with the person's stop so this recovery republishes the ledger with it, and a retry meets that record, never a settled drive without it.
    if (restoreIdlePersonStop(stateDir, pr, idle, reason)) return null;
    console.log(
      `PR #${pr}'s idle driver record was replaced by another acquisition while the stop was recorded — the person's stop (acquisition ${idle.started}) is not on the ledger; not reporting it settled.`,
    );
    return 1;
  }
  if (now.started !== idle.started || now.personStop === undefined) {
    console.log(
      `PR #${pr}'s retained driver record (started ${idle.started}) changed while the stop was recorded — the person's stop is not on the ledger; not reporting it settled.`,
    );
    return 1;
  }
  return null;
}

/** Record the stop, then settle the ledger the idle drive left; the exit code `--stop` ends with. */
export async function settleIdleStop(
  stateDir: string,
  pr: string,
  row: { diag: { started: string } | null },
  expectStarted: string,
  reason: string,
): Promise<number> {
  const { exit: refused, acquired } = markIdleStop(
    stateDir,
    pr,
    expectStarted,
    reason,
  );
  if (refused !== null) return refused;
  // A record may stay as a retained CI-hold witness after the ledger is settled; only the outcome says which.
  console.log(
    (await recoverIdleStop(stateDir, pr, row, acquired)) === "settled"
      ? `PR #${pr}'s idle ledger is settled.`
      : `PR #${pr}'s idle ledger is not settled: a ledger write is still owed.`,
  );
  return 1;
}
