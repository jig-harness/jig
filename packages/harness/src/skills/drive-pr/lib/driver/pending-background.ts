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
 * Linux's; another POSIX host can only tell that the pass's process group is
 * empty, and keeps the locks while it is not. A Windows
 * host finds the descendants in the process tree the driver followed while the
 * pass ran (`windows-pass-tree.ts`).
 */
import {
  KILL_ESCALATE_MS,
  type RunHandle,
} from "../../../../../../../plugin/shared/drive/proc.ts";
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
  stopPendingTasks,
  waitForTasks,
} from "./pass-processes.ts";
import { retainHeldPass, UNWITNESSED_KILL } from "./held-pass-tasks.ts";
import { forgetPendingPass } from "./pending-pass-record.ts";
import { PASS_DEADLINE_EXIT } from "./settings.ts";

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

/**
 * Settle a pass whose tasks could not be witnessed gone. `null` once a later
 * scan has witnessed them gone after all; otherwise the exit to stop with, the
 * locks kept and the pass recorded for the next driver.
 */
async function stopOnUnwitnessedPass(
  context: DriveRoundContext,
  pass: PendingPass,
  reason: string,
  exit: number,
): Promise<number | null> {
  if ((await retainHeldPass(context.held, pass, reason)) === "gone") {
    console.error("  They are gone now.");
    return null;
  }
  driverRuntime.stopProbe = recordProbeStop(exit, {
    state: LIVENESS_READ_FAILED,
    reason,
    failure: "read",
  });
  driverRuntime.retainedPassStop = true;
  context.held.length = 0;
  driverRuntime.stopLeftWork = await measureStop();
  return exit;
}

/**
 * Stop what a pass left running: the tasks that were stopped, none when it
 * left none, or `exit` when they could not be witnessed gone or not be looked
 * for (the locks stay held). `found` says how the pass ended, before their
 * count.
 */
async function endPendingTasks(
  context: DriveRoundContext,
  round: number,
  pass: PendingPass,
  found: (count: number) => string,
  exit = PERSON_STOP_EXIT as number,
): Promise<number | PendingTask[]> {
  // A process on its way out (a helper closing after its input ended) is
  // given the driver's kill grace before it counts as left running.
  const scan = await waitForTasks(pass, KILL_ESCALATE_MS);
  if ("unknown" in scan) {
    console.error(
      `could not look for processes the pass on round ${round} left running: ${scan.unknown}. NOT releasing this drive's locks. Recheck the processes and re-arm after the scan clears.`,
    );
    return (
      (await stopOnUnwitnessedPass(context, pass, scan.unknown, exit)) ?? []
    );
  }
  const { tasks } = scan;
  if (tasks.length === 0) return tasks;
  console.error(`pass on round ${round} ${found(tasks.length)}:`);
  for (const line of describeTasks(tasks)) console.error(line);
  const unstopped = await stopPendingTasks(pass);
  if (unstopped === null) {
    console.error("  Stopped them.");
    return tasks;
  }
  const reason = typeof unstopped === "string" ? unstopped : unstopped.unknown;
  console.error(
    `  They could NOT be witnessed gone (${reason}). NOT releasing this drive's locks: a live task under a released lock could go on writing the tree. Stop them, then re-arm.`,
  );
  return (await stopOnUnwitnessedPass(context, pass, reason, exit)) ?? tasks;
}

/**
 * After a pass that exited `0`: stop any task it left running, release
 * `guard`, and restart the pass within the drive's restart budget
 * (`"continue"`), whatever the tree holds: the task may have been validation
 * the pass never saw finish. `null` when it left no task or when the budget is
 * spent: the drive then goes on as for any completed pass. An exit when a task
 * could not be witnessed gone, or a directive arrived while the pass ran.
 */
export async function restartAfterPendingTasks(
  context: DriveRoundContext,
  round: number,
  pass: PendingPass,
  guard: Disposable,
): Promise<number | "continue" | null> {
  const tasks = await endPendingTasks(
    context,
    round,
    pass,
    (count) =>
      `exited 0 with ${count} process(es) it started still running in the background; a headless pass has no next turn to receive their result`,
  );
  guard[Symbol.dispose]();
  if (typeof tasks === "number") return tasks;
  forgetPendingPass(context.held);
  if (tasks.length === 0) return null;
  const mailbox = await context.mailboxCheckpoint();
  if (typeof mailbox === "number") return mailbox;
  const leftovers = await passLeftovers();
  for (const line of describeLeftovers(leftovers)) console.error(`  ${line}`);
  // A clean tree does not show the stopped task was irrelevant: it may have
  // been the gates of a fix the pass had already pushed. The pass runs again
  // either way, within the budget.
  return await admitRestart(context, round, tasks, leftovers);
}

/**
 * After a pass that did not complete: stop what it left running, before a
 * pause, a retry or the drive's own exit can follow it, and release its guard.
 * A pass the driver killed at its deadline (`killed`) must also be witnessed
 * gone by the handle that killed it. The exit when either could not be
 * established (the locks stay held), or `null`.
 */
export async function endFailedPass(
  context: DriveRoundContext,
  round: number,
  pass: { pending: PendingPass; guard: Disposable },
  killed: Pick<RunHandle, "stop"> | null,
): Promise<number | null> {
  using _guard = pass.guard;
  // The spawn failed: there is no process to look for.
  if (pass.pending.pgid === undefined) return null;
  const exit = killed === null ? PERSON_STOP_EXIT : PASS_DEADLINE_EXIT;
  const tasks = await endPendingTasks(
    context,
    round,
    pass.pending,
    (count) =>
      `ended with ${count} process(es) it started still running; stopping them before the drive goes on`,
    exit,
  );
  if (typeof tasks === "number") return tasks;
  if (killed === null || (await killed.stop())) {
    forgetPendingPass(context.held);
    return null;
  }
  console.error(`  ${UNWITNESSED_KILL}. NOT releasing this drive's locks.`);
  return await stopOnUnwitnessedPass(
    context,
    pass.pending,
    UNWITNESSED_KILL,
    exit,
  );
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
