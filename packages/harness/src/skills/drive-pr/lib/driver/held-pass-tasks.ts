/**
 * Stop, witnessed, what a pass whose push was held left running, before the
 * held result lets the loop run another pass in the same tree.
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
import {
  scanWindowsPassTasks,
  stopWindowsPassTasks,
} from "./pass-windows-tasks.ts";

/**
 * Scan for processes the held pass started that are still running and stop
 * them, witnessed. `null` when none is left; otherwise why they could not be
 * looked for or witnessed gone, and the caller must keep the tree's locks.
 */
export async function stopHeldPassTasks(
  pass: PendingPass,
  what: string,
  options: { held?: boolean } = {},
): Promise<string | null> {
  const subject =
    options.held === false
      ? `the ${what} pass`
      : `the ${what} whose push was held`;
  if (process.platform === "win32") {
    const scanned = await scanWindowsPassTasks(pass);
    if ("unknown" in scanned) return scanned.unknown;
    if (scanned.tasks.length === 0) return null;
    console.error(
      `${subject} left ${scanned.tasks.length} process(es) it started still running; stopping them before the round runs again:`,
    );
    for (const line of describeTasks(scanned.tasks)) console.error(line);
    const unstopped = await stopWindowsPassTasks(scanned.tasks);
    if (unstopped === null) {
      console.error("  Stopped them.");
      return null;
    }
    return unstopped;
  }
  const scan = await waitForTasks(pass, KILL_ESCALATE_MS);
  if ("unknown" in scan) return scan.unknown;
  if (scan.tasks.length === 0) return null;
  console.error(
    `${subject} left ${scan.tasks.length} process(es) it started still running; stopping them before the round runs again:`,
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
