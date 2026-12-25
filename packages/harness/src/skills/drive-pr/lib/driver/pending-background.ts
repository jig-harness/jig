/**
 * A pass that ended its turn with a background task still running.
 *
 * A headless pass has no next turn, so a task it started in the background
 * (the gates, most often) reports to nobody, and the pass exits `0` with its
 * promised fixes unshipped although it only needed to wait. The driver gives
 * every review pass a token in its environment (`PASS_TOKEN_VARIABLE`), which
 * every process the pass starts inherits, a shell that left the pass's
 * process group or session included. When the pass exits `0`, a live process
 * still carrying the token, or still in the pass's process group, after a
 * short grace for one already on its way out, is such a task. The driver
 * stops it, witnessed, binding each signal to the process's creation
 * identity. It then restarts the pass in the same tree and tells it what
 * happened, within the restarts the drive has for a pass killed at its
 * deadline (`drive.pass_deadline_retries`, one count for both causes); the
 * stopped task may have been validation, so a clean tree does not excuse the
 * restart. A pass past the budget is taken as a completed pass. A scan
 * retries an unreadable possible descendant before stopping the drive
 * with its locks held. Only the program name of a task is recorded.
 *
 * The token is read from `/proc/<pid>/environ`, so the environment scan is
 * Linux's; another POSIX host finds only the pass's own process group, and a
 * Windows host finds nothing.
 */
import { KILL_ESCALATE_MS } from "../../../../../../../plugin/shared/drive/proc.ts";
import type { DriveRoundContext } from "./round-context.ts";
import {
  admitPassRestart,
  describeLeftovers,
  inheritedHeadOf,
  type PassLeftovers,
  passLeftovers,
} from "./restart.ts";
import { measureStop } from "./stop-measure.ts";
import { driverRuntime } from "./runtime.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { LIVENESS_READ_FAILED, recordProbeStop } from "../status/probe-stop.ts";
import {
  describeTasks,
  type PendingPass,
  type PendingTask,
  PASS_TOKEN_VARIABLE,
  passStartLowerBound,
  stopPendingTasks,
  waitForTasks,
} from "./pass-processes.ts";
import { rememberPendingPass } from "./pending-pass-record.ts";
import {
  scanWindowsPassTasks,
  stopWindowsPassTasks,
} from "./pass-windows-tasks.ts";

/** The notice the pass restarted after one that left a task running reads. */
function backgroundNotice(
  round: number,
  tasks: PendingTask[],
  leftovers: PassLeftovers,
): string {
  const inherited = inheritedHeadOf(leftovers);
  return [
    `RESTARTED AFTER A PASS LEFT A BACKGROUND TASK: the pass on round ${round} ended its turn with ${tasks.length} process(es) it started still running. A headless pass has no next turn, so nothing would have reported their result; the driver stopped them:`,
    ...describeTasks(tasks),
    "Nothing the pass did was rolled back. What it left in this tree:",
    ...describeLeftovers(leftovers),
    "Run every step the round depends on in the foreground and wait for it within this turn, the gates above all (SKILL.md § Driver pass). Finish, validate and push what is sound, discard what is not on purpose, then triage as usual.",
    ...(inherited === ""
      ? []
      : [
          `This pass inherits the earlier pass's work at local HEAD ${inherited}. Run the § 1 gate with \`--inherited-head ${inherited}\`: without it the gate reads unpushed commits as HEAD_LAG, and can read a tree with only uncommitted edits as converged. Push what is sound through finish-round like any fix of this round.`,
        ]),
  ].join("\n");
}

/** The exit for a stop a person settles (`INDETERMINATE`). */
const PERSON_STOP_EXIT = DRIVE_EXIT.INDETERMINATE;

async function stopOnUnreadablePass(
  context: DriveRoundContext,
  round: number,
  pass: PendingPass,
  reason: string,
): Promise<number> {
  console.error(
    `could not look for processes the pass on round ${round} left running: ${reason}. NOT releasing this drive's locks. Recheck the processes and re-arm after the scan clears.`,
  );
  driverRuntime.stopProbe = recordProbeStop(PERSON_STOP_EXIT, {
    state: LIVENESS_READ_FAILED,
    reason,
    failure: "read",
  });
  driverRuntime.retainedPassStop = rememberPendingPass(
    context.held,
    pass,
    reason,
  );
  context.held.length = 0;
  driverRuntime.stopLeftWork = await measureStop();
  return PERSON_STOP_EXIT;
}

/**
 * After a pass that exited `0` with `passEnv`: stop any task it left running
 * and restart the pass within the drive's restart budget (`"continue"`),
 * whatever the tree holds: the task may have been validation the pass never
 * saw finish. `null` when it left no task or when the budget is spent: the
 * drive then goes on as for any completed pass. An exit when a task could
 * not be witnessed gone or not be looked for (the locks stay held) or a
 * directive arrived while the pass ran.
 */
export async function restartAfterPendingTasks(
  context: DriveRoundContext,
  round: number,
  passEnv: NodeJS.ProcessEnv,
  pgid: number | undefined,
  start: number | undefined,
  ancestors?: number[],
  cgroup?: string,
  cgroupNamespace?: string,
): Promise<number | "continue" | null> {
  const pass = {
    token: passEnv[PASS_TOKEN_VARIABLE] ?? "",
    pgid,
    start: start ?? passStartLowerBound(),
    ...(ancestors === undefined ? {} : { ancestors }),
    ...(cgroup === undefined ? {} : { cgroup }),
    ...(cgroupNamespace === undefined ? {} : { cgroupNamespace }),
  };
  if (process.platform === "win32") {
    const scanned = await scanWindowsPassTasks(pass);
    if ("unknown" in scanned)
      return stopOnUnreadablePass(context, round, pass, scanned.unknown);
    const tasks = scanned.tasks;
    if (tasks.length === 0) return null;
    console.error(
      `pass on round ${round} exited 0 with ${tasks.length} process(es) it started still running in the background; a headless pass has no next turn to receive their result:`,
    );
    for (const line of describeTasks(tasks)) console.error(line);
    const unstopped = await stopWindowsPassTasks(tasks);
    if (unstopped !== null) {
      console.error(
        `  They could NOT be witnessed gone (${unstopped}). NOT releasing this drive's locks: a live task under a released lock could go on writing the tree. Stop them, then re-arm.`,
      );
      context.held.length = 0;
      driverRuntime.stopLeftWork = await measureStop();
      return PERSON_STOP_EXIT;
    }
    console.error("  Stopped them.");
    const mailbox = await context.mailboxCheckpoint();
    if (typeof mailbox === "number") return mailbox;
    const leftovers = await passLeftovers();
    for (const line of describeLeftovers(leftovers)) console.error(`  ${line}`);
    return await admitRestart(context, round, tasks, leftovers);
  }
  // A process on its way out (a helper closing after its input ended) is
  // given the driver's kill grace before it counts as left running.
  const scan = await waitForTasks(pass, KILL_ESCALATE_MS);
  if ("unknown" in scan)
    return stopOnUnreadablePass(context, round, pass, scan.unknown);
  const { tasks } = scan;
  if (tasks.length === 0) return null;
  console.error(
    `pass on round ${round} exited 0 with ${tasks.length} process(es) it started still running in the background; a headless pass has no next turn to receive their result:`,
  );
  for (const line of describeTasks(tasks)) console.error(line);
  const unstopped = await stopPendingTasks(pass);
  if (unstopped !== null && typeof unstopped !== "string")
    return stopOnUnreadablePass(context, round, pass, unstopped.unknown);
  if (unstopped !== null) {
    console.error(
      `  They could NOT be witnessed gone (${unstopped}). NOT releasing this drive's locks: a live task under a released lock could go on writing the tree. Stop them, then re-arm.`,
    );
    context.held.length = 0;
    driverRuntime.stopLeftWork = await measureStop();
    return PERSON_STOP_EXIT;
  }
  console.error("  Stopped them.");
  const mailbox = await context.mailboxCheckpoint();
  if (typeof mailbox === "number") return mailbox;
  const leftovers = await passLeftovers();
  for (const line of describeLeftovers(leftovers)) console.error(`  ${line}`);
  // A clean tree does not show the stopped task was irrelevant: it may have
  // been the gates of a fix the pass had already pushed. The pass runs again
  // either way, within the budget.
  return await admitRestart(context, round, tasks, leftovers);
}

/** Restart the pass within the budget, or `null` when it cannot be. */
async function admitRestart(
  context: DriveRoundContext,
  round: number,
  tasks: PendingTask[],
  leftovers: PassLeftovers,
): Promise<"continue" | null> {
  const restart = await admitPassRestart(
    context.pr,
    context.deadlineRetryBudget,
    "background-pending",
  );
  if (restart === null) {
    console.error(
      "  Could not record a restart in the drive state, so the restart budget cannot be enforced: not restarting the pass.",
    );
    return null;
  }
  if (!restart.admitted) {
    console.error(
      `  The pass restart budget is spent (${context.deadlineRetryBudget}, drive.pass_deadline_retries; ${restart.taken} restart(s) already taken by this drive): not restarting the pass.`,
    );
    return null;
  }
  console.error(
    `  Restarting: pass restart ${restart.taken} of ${context.deadlineRetryBudget} for this drive (drive.pass_deadline_retries). What the pass left stays in the tree for the next pass.`,
  );
  context.passNotice = backgroundNotice(round, tasks, leftovers);
  context.inheritedHead = inheritedHeadOf(leftovers);
  context.inheritsOperation =
    leftovers.operation !== null || !leftovers.operationProbed;
  // The pass did not complete its round: it must not count toward the stall
  // streak, which compares the gates around completed passes.
  context.prevFingerprint = null;
  context.noopRounds = 0;
  return "continue";
}
