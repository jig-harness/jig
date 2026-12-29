/**
 * What follows a repair pass's end before anything else may: its leftovers
 * stopped and witnessed, its locks touched, the account identity read again.
 */
import { refreshAccountIdentityBeforeSpawn } from "./identity.ts";
import {
  guardPassTasks,
  retainHeldPass,
  stopHeldPassTasks,
  UNWITNESSED_KILL,
} from "./held-pass-tasks.ts";
import { finishDriverPassRegistrations, touchLock } from "./lifecycle.ts";
import type { DriveLock } from "./locks.ts";
import type { PendingPass } from "./pass-processes.ts";
import { forgetPendingPass } from "./pending-pass-record.ts";
import type { RoundPassResult } from "./pass-round.ts";
import { driverRuntime } from "./runtime.ts";
import type { RepairDispatch } from "./settings.ts";

/** A repair pass that has ended, and where its descendants are looked for. */
interface RepairedPass {
  spawned: PendingPass;
  task: string;
  pushHeld: boolean;
}

/**
 * End everything a finished repair pass may have left, before a post-pass
 * mailbox checkpoint can: a pause wait there can run for minutes, and a stop
 * signal during it releases the locks. A signal that arrives while this looks
 * goes through the same tasks (`guardPassTasks`). The dispatch to report when
 * something could not be witnessed gone, or `null`.
 */
export async function settleRepairPass(
  res: RoundPassResult,
  handle: (typeof driverRuntime)["activePass"],
  locks: DriveLock[],
  agent: string[],
  pass: RepairedPass,
): Promise<RepairDispatch | null> {
  using _guard = guardPassTasks(locks, pass.spawned);
  if (!(await finishDriverPassRegistrations(locks)))
    return {
      dispatched: true,
      code: 1,
      timedOut: false,
      pushHeld: false,
      // Cleanup could not be confirmed and the locks were dropped.
      unwitnessed: true,
      postPassMailboxExit: null,
    };
  const unwitnessed = await unstoppedPassTasks(pass, res, handle, locks);
  if (unwitnessed !== null) return unwitnessed;
  for (const lock of locks) touchLock(lock);
  await refreshIdentityAfterRepair(locks, agent);
  return null;
}

/**
 * What a repair pass left running is stopped, witnessed, before any post-pass
 * mailbox checkpoint, retry or lock release: a held pass retries, any pass may
 * pause and be signalled while a descendant still writes the tree. A pass
 * killed at its deadline must also be witnessed gone by the handle that killed
 * it: a signal sent is not a process ended. The dispatch to report when either
 * could not be established (the locks are kept, with the pass recorded for the
 * next driver), or `null`.
 */
async function unstoppedPassTasks(
  { spawned, task, pushHeld }: RepairedPass,
  res: RoundPassResult,
  handle: (typeof driverRuntime)["activePass"],
  locks: DriveLock[],
): Promise<RepairDispatch | null> {
  const left = await stopHeldPassTasks(spawned, task, pushHeld);
  const witnessed = !res.timedOut || handle === null || (await handle.stop());
  const unstopped = left ?? (witnessed ? null : UNWITNESSED_KILL);
  if (unstopped === null) {
    forgetPendingPass(locks);
    return null;
  }
  if ((await retainHeldPass(locks, spawned, unstopped)) === "gone") {
    console.error("  They are gone now.");
    return null;
  }
  driverRuntime.retainedPassStop = true;
  console.error(
    `  They could NOT be witnessed gone (${unstopped}). NOT releasing this drive's locks: a live task under a released lock could go on writing the tree. Stop them, then re-arm.`,
  );
  locks.length = 0;
  return {
    dispatched: true,
    code: res.code === 0 ? 1 : res.code,
    timedOut: res.timedOut,
    pushHeld: false,
    unwitnessed: true,
    postPassMailboxExit: null,
  };
}

/**
 * The account-identity refresh after a repair pass, as the ordinary pass
 * takes it after its own.
 */
async function refreshIdentityAfterRepair(
  locks: DriveLock[],
  agent: string[],
): Promise<void> {
  // Mirror the ordinary-pass path's post-pass refresh, bounded retry
  // included: the pass has ended, which is the exact
  // window a file-backed login change during THIS repair pass needs closed
  // before the next spawn — the CI-repair budget (default 2) lets the loop
  // re-gate and dispatch a second repair pass well inside one heartbeat
  // interval, same as the ordinary path's own back-to-back-spawn risk. A
  // bare, unretried call here left a merely-transient rewrite failure
  // unretried right up to that next spawn — see
  // `refreshAccountIdentityBeforeSpawn`'s own header. Its `compromised` side
  // effect is picked up by both call sites' existing
  // `if (compromised !== '')` check immediately after this returns —
  // there is nothing further to do with it here.
  const identitySynced = await refreshAccountIdentityBeforeSpawn(locks, agent);
  if (driverRuntime.compromised === "" && !identitySynced) {
    // Not a takeover — an ordinary, still-unresolved transient failure
    // after every retry. Proceeding anyway, same posture as the
    // ordinary-pass spawn: the heartbeat resumes retrying once this repair
    // pass's caller reaches its own next tick, and a repair pass must not
    // stall over a DISPLAY value.
    console.error(
      "  the account-identity claim rewrite did not land after the repair pass — proceeding with a possibly-stale display; the heartbeat retries before the next spawn.",
    );
  }
}
