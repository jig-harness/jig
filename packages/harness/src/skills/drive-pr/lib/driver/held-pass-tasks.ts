/**
 * Stop, witnessed, what a repair pass left running, before a pause, another
 * pass in the same tree or a lock release can follow it.
 */
import { KILL_ESCALATE_MS } from "../../../../../../../plugin/shared/drive/proc.ts";
import type { DriveLock } from "./locks.ts";
import {
  describeTasks,
  type PendingPass,
  stopPendingTasks,
  waitForTasks,
} from "./pass-processes.ts";
import { rememberPendingPass } from "./pending-pass-record.ts";
import { driverRuntime } from "./runtime.ts";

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

/** How long the driver waits between attempts to record or witness a pass. */
const RETAIN_RETRY_MS = 1_000;

/**
 * Settle a held pass whose tasks could not be witnessed gone: `"recorded"`
 * once its identity is stored where a later driver rechecks it, or `"gone"`
 * once a later scan witnesses the tasks gone. While neither holds, this
 * process stays alive with its locks: an exit would leave locks that read as
 * ordinary stale ones, and the next driver would recover them beside the task.
 */
export async function retainHeldPass(
  locks: readonly DriveLock[],
  pass: PendingPass,
  reason: string,
): Promise<"recorded" | "gone"> {
  if (rememberPendingPass(locks, pass, reason)) return "recorded";
  console.error(
    `  The pass could not be recorded against this drive's locks either (${reason}). Staying alive and keeping the locks until the record can be written or the processes are gone. Make the drive state directory writable, or stop the processes.`,
  );
  // A signal or a lost lock ends the drive through the active pass: without
  // one, the shutdown would release the locks beside the task.
  driverRuntime.activePass = {
    pid: pass.pgid,
    exited: Promise.resolve(),
    stop: async () => {
      if ((await stopPendingTasks(pass)) === null) return true;
      rememberPendingPass(locks, pass, reason);
      return false;
    },
  };
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, RETAIN_RETRY_MS));
    const gone = (await stopPendingTasks(pass)) === null;
    if (driverRuntime.driverShuttingDown)
      await new Promise<never>(() => {
        // The shutdown coordinator owns process exit.
      });
    if (!gone && !rememberPendingPass(locks, pass, reason)) continue;
    driverRuntime.activePass = null;
    return gone ? "gone" : "recorded";
  }
}
