/**
 * Stop, witnessed, what a pass whose push was held left running, before the
 * held result lets the loop run another pass in the same tree.
 */
import { KILL_ESCALATE_MS } from "../../../../../../../plugin/shared/drive/proc.ts";
import {
  describeTasks,
  type PendingPass,
  stopPendingTasks,
  waitForTasks,
} from "./pass-processes.ts";

/**
 * Scan for processes the held pass started that are still running and stop
 * them, witnessed. `null` when none is left; otherwise why they could not be
 * looked for or witnessed gone, and the caller must keep the tree's locks.
 */
export async function stopHeldPassTasks(
  pass: PendingPass,
  what: string,
): Promise<string | null> {
  if (process.platform === "win32") return null;
  const scan = await waitForTasks(pass, KILL_ESCALATE_MS);
  if ("unknown" in scan) return scan.unknown;
  if (scan.tasks.length === 0) return null;
  console.error(
    `the ${what} whose push was held left ${scan.tasks.length} process(es) it started still running; stopping them before the round runs again:`,
  );
  for (const line of describeTasks(scan.tasks)) console.error(line);
  const unstopped = await stopPendingTasks(pass);
  if (unstopped === null) {
    console.error("  Stopped them.");
    return null;
  }
  return typeof unstopped === "string" ? unstopped : unstopped.unknown;
}
