/**
 * Stop, witnessed, what a repair pass left running, before a pause, another
 * pass in the same tree or a lock release can follow it.
 */
import {
  KILL_ESCALATE_MS,
  type RunHandle,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import type { DriveLock } from "./locks.ts";
import {
  describeTasks,
  type PendingPass,
  stopPendingTasks,
  waitForTasks,
} from "./pass-processes.ts";
import {
  forgetPendingPass,
  rememberPendingPass,
} from "./pending-pass-record.ts";
import { driverRuntime } from "./runtime.ts";

/** Why a pass killed at its deadline is kept as possibly still running. */
export const UNWITNESSED_KILL =
  "the pass was killed at its deadline and its termination could NOT be witnessed";

/**
 * Scan for processes the pass started that are still running and stop
 * them, witnessed. `null` when none is left; otherwise why they could not be
 * looked for or witnessed gone, and the caller must keep the tree's locks.
 */
export async function stopHeldPassTasks(
  pass: PendingPass,
  what: string,
  pushHeld = true,
): Promise<string | null> {
  // The spawn failed or was refused: there is no process to look for.
  if (pass.pgid === undefined) return null;
  const scan = await waitForTasks(pass, KILL_ESCALATE_MS);
  if ("unknown" in scan) return scan.unknown;
  if (scan.tasks.length === 0) return null;
  console.error(
    `the ${what} ${pushHeld ? "whose push was held" : "pass"} left ${scan.tasks.length} process(es) it started still running; stopping them before the drive goes on:`,
  );
  for (const line of describeTasks(scan.tasks)) console.error(line);
  const unstopped = await stopPendingTasks(pass);
  if (unstopped === null) {
    console.error("  Stopped them.");
    return null;
  }
  return typeof unstopped === "string" ? unstopped : unstopped.unknown;
}

/**
 * How long the driver waits between attempts to record or witness a pass; a
 * look costs a PowerShell start on Windows.
 */
const retainRetryMs = (): number =>
  process.platform === "win32" ? 5_000 : 1_000;

/**
 * Make a stop signal or a lost lock end the drive through the pass's
 * processes. Without an active pass the shutdown would release the locks
 * beside one that is still running.
 */
export function guardPassTasks(
  locks: readonly DriveLock[],
  pass: PendingPass,
  reason = "the driver was stopped before the pass's processes were looked for",
): Disposable {
  const handle: RunHandle = {
    pid: pass.pgid,
    exited: Promise.resolve(),
    stop: async () => {
      if (pass.pgid === undefined || (await stopPendingTasks(pass)) === null)
        return true;
      rememberPendingPass(locks, pass, reason);
      return false;
    },
  };
  driverRuntime.activePass = handle;
  return {
    [Symbol.dispose]() {
      if (driverRuntime.activePass === handle) driverRuntime.activePass = null;
    },
  };
}

/**
 * The running pass as a stop or a lost lock must end it: after its process
 * group and tree, also what carries its token elsewhere, such as a helper in
 * a session of its own whose parent has exited. Only Linux can look for that.
 * What is not witnessed gone answers `false`: the locks then stay, with the
 * record the pass got when it started.
 */
export function guardRunningPass(
  handle: RunHandle,
  pass: PendingPass | undefined,
): RunHandle {
  if (process.platform !== "linux" || pass === undefined) return handle;
  let stopping: Promise<boolean> | null = null;
  const stopAll = async (): Promise<boolean> => {
    const groupGone = await handle.stop();
    return (await stopPendingTasks(pass)) === null && groupGone;
  };
  return {
    ...handle,
    stop: () => {
      stopping ??= stopAll();
      return stopping;
    },
  };
}

/**
 * Settle a held pass whose tasks could not be witnessed gone: `"recorded"`
 * once its identity is stored where a later driver rechecks it, or `"gone"`
 * once a later scan witnesses the tasks gone. While neither holds, this
 * process stays alive with its locks: an exit would leave locks that read as
 * ordinary stale ones, and the next driver would recover them beside the task.
 * On Windows a record is not enough: only this process has followed the pass's
 * tree, so no later driver could witness the tasks gone.
 */
export async function retainHeldPass(
  locks: readonly DriveLock[],
  pass: PendingPass,
  reason: string,
): Promise<"recorded" | "gone"> {
  const windows = process.platform === "win32";
  const recorded = rememberPendingPass(locks, pass, reason) !== "failed";
  if (recorded && !windows) return "recorded";
  console.error(
    windows
      ? `  Staying alive and keeping the locks until the processes are gone (${reason}).`
      : `  The pass could not be recorded against this drive's locks either (${reason}). Staying alive and keeping the locks until the record can be written or the processes are gone. Make the drive state directory writable, or stop the processes.`,
  );
  using _guard = guardPassTasks(locks, pass, reason);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, retainRetryMs()));
    const gone = (await stopPendingTasks(pass)) === null;
    if (driverRuntime.driverShuttingDown)
      await new Promise<never>(() => {
        // The shutdown coordinator owns process exit.
      });
    if (gone) {
      forgetPendingPass(locks);
      return "gone";
    }
    if (!windows && rememberPendingPass(locks, pass, reason) !== "failed")
      return "recorded";
  }
}
