// The handoff from `foreground-wait.ts launch` to the runner it started: the
// runner's identity is recorded in the pass's process registry, and `launch`
// returns only once the runner has started the command. Until then the
// command is not in the runner's process tree, so a cancellation that captured
// the recorded runner's tree in that interval would end the runner and miss
// the command it started next, which would then run on unsupervised.
import type { spawn } from "node:child_process";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import {
  handoffProcessRegistration,
  processCompletionPath,
  processIdentityCompleted,
} from "../../../../../../plugin/shared/process-registry.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";

type Runner = ReturnType<typeof spawn>;

/** How often the launcher checks whether its runner has started the command. */
const START_POLL_MS = 10;

type StartupResult = {
  note?: string;
  treeWitnessed?: boolean;
  /** Explicit even when the registry completion authority omits the public note. */
  started?: boolean;
  /** False when startup began but the launcher could not safely hand it off. */
  startupSucceeded?: boolean;
};
type StartupEvidence = { started: boolean; result: StartupResult | null };

export interface RunnerProgress {
  /** The runner has recorded the command's pid. */
  commandStarted: () => boolean;
  /** Null when absent, or "unreadable" when the observation is inconclusive. */
  result: () => StartupResult | "unreadable" | null;
  /**
   * The runner's live tree with the identities it holds now, or null when
   * the process table cannot say. Called while the launcher still holds the
   * runner's child handle, so the pid cannot belong to anyone else.
   */
  captureRunnerTree: () => Promise<readonly TreeRow[] | null>;
  /** Ask the runner to end the launch: it checks before and after it spawns. */
  requestCancel: () => void;
  /** Publish a failed launch's result, unwitnessed unless cleanup was proved. */
  recordFailure: (witnessed: boolean, note: string) => void;
  /**
   * End what a capture holds and say what happened: `none` when it holds
   * nothing but the runner, `ended` when every process was seen gone,
   * `unconfirmed` when one was not.
   */
  endCaptured: (
    tree: readonly TreeRow[],
    runnerPid: number,
  ) => Promise<"none" | "ended" | "unconfirmed">;
}

type TreeRow = { pid: number; start: string };

/** How long ending the runner may take after the budget ran out. */
const CLEANUP_MS = 5_000;

/**
 * Record the runner's identity while the child handle still proves
 * ownership, then wait until the runner has started the command, settled
 * without it, or exited. `startBudgetMs` bounds the wait: the runner binds
 * its own identity first, and settles with a result when it cannot. Returns
 * the exit status of `launch`: 0 after printing `launchedLine`, or
 * 1 (after saying so) when the budget ran out with none of these having happened; the
 * runner is then ended here and waited for, since returning with it live would
 * leave it free to start the command after `launch` reported failure; a command
 * it started in that instant is ended with it.
 */
export async function handOffToRunner(
  runner: Runner,
  registration: { registry: string | undefined; entry: string },
  progress: RunnerProgress,
  startBudgetMs: number,
  launchedLine: string,
): Promise<number> {
  const { registry, entry } = registration;
  const exited = () => runner.exitCode !== null || runner.signalCode !== null;
  const evidence: StartupEvidence = { started: false, result: null };
  const observeResult = () => (evidence.result ??= readableResult(progress));
  if (registry && runner.pid !== undefined) {
    const authority = processCompletionPath(registry, entry);
    const identity = { pid: runner.pid, start: "", resultFile: authority };
    await handoffProcessRegistration(
      registry,
      entry,
      runner.pid,
      () => processIdentityCompleted(identity),
      () => !exited() && observeResult() === null,
      { resultFile: authority },
    );
  }
  const confirmed = await waitFor(() => {
    evidence.started = progress.commandStarted();
    return observeResult() !== null || evidence.started || exited();
  }, startBudgetMs);
  if (!confirmed)
    return await abandonLaunch(runner, progress, startBudgetMs, launchedLine);
  const { started, result } = evidence;
  if (result === null && !started) {
    console.error(
      "foreground-wait: launch failed: supervisor exited without recording startup",
    );
    return 1;
  }
  if (result?.note?.startsWith(LAUNCH_CANCELLED_NOTE)) {
    await waitFor(exited, CLEANUP_MS);
    console.error(`foreground-wait: launch failed: ${result.note}`);
    return 1;
  }
  // A completion authority can arrive before its public result copy. Its
  // note is intentionally not part of that authority, so a runner refusal
  // must carry a durable startup outcome rather than fall through to success.
  // That outcome is checked whether or not the command identity was recorded:
  // a cancelled launch can write cmd.pid while it ends the command, and its
  // note-less authority must not then read as a successful handoff.
  if (result?.startupSucceeded === false) {
    console.error(
      "foreground-wait: launch failed: the runner reported a failed startup",
    );
    return 1;
  }
  if (!started && result?.started !== true) {
    console.error(
      "foreground-wait: launch failed: the runner settled without starting the command",
    );
    return 1;
  }
  console.log(launchedLine);
  return 0;
}

/** The note a runner's result carries when it ended the launch on request. */
export const LAUNCH_CANCELLED_NOTE = "launch cancelled";

function readableResult(progress: RunnerProgress): StartupResult | null {
  const result = progress.result();
  return result === "unreadable" ? null : result;
}

function outcomeOf(
  result: StartupResult | null,
): { cancelled: boolean; witnessed: boolean } | null {
  if (result === null) return null;
  return {
    cancelled: result.note?.startsWith(LAUNCH_CANCELLED_NOTE) === true,
    witnessed: result.treeWitnessed === true,
  };
}

async function waitFor(until: () => boolean, ms: number): Promise<boolean> {
  const deadline = currentMs() + ms;
  while (!until()) {
    if (currentMs() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
  }
  return true;
}

/**
 * The budget ran out. Ask the runner to end the launch itself: it checks the
 * request before it spawns the command and again right after, so the command
 * cannot appear unsupervised on any platform, and its own result says whether
 * its tree was witnessed gone. Only a runner that does not answer is frozen,
 * its tree captured with identities, and ended from that capture; when no
 * capture can be taken the runner is resumed, not killed, because it is the
 * only anchor to the command. A launch ended without the runner's own result
 * records one, so later launches see whether it was proved clean.
 */
async function abandonLaunch(
  runner: Runner,
  progress: RunnerProgress,
  startBudgetMs: number,
  launchedLine: string,
): Promise<number> {
  const exited = () => runner.exitCode !== null || runner.signalCode !== null;
  try {
    progress.requestCancel();
  } catch (error) {
    swallow(error, "launch cancellation request could not be recorded");
  }
  const answered: { reply: StartupResult | null } = { reply: null };
  await waitFor(() => {
    answered.reply = readableResult(progress);
    return answered.reply !== null || exited();
  }, CLEANUP_MS);
  const outcome = outcomeOf(answered.reply);
  // The completion authority omits the cancellation note but keeps the
  // runner's explicit startup outcome, and a cancelled launch can record the
  // command's identity while it ends it. A recorded identity therefore never
  // turns an explicit failed startup into a successful handoff here either.
  if (answered.reply?.startupSucceeded === false) {
    await waitFor(exited, CLEANUP_MS);
    console.error(
      "foreground-wait: launch failed: the runner reported a failed startup",
    );
    return 1;
  }
  if (outcome !== null && !outcome.cancelled && progress.commandStarted()) {
    console.log(launchedLine);
    return 0;
  }
  let witnessed: boolean;
  let started = progress.commandStarted();
  if (outcome !== null) {
    witnessed = outcome.witnessed;
  } else {
    const forced = await endUnansweringRunner(runner, progress);
    witnessed = forced.witnessed;
    started = started || forced.started;
    try {
      progress.recordFailure(witnessed, LAUNCH_CANCELLED_NOTE);
    } catch (error) {
      swallow(error, "launch cancellation outcome could not be recorded");
    }
  }
  if (witnessed && !started) {
    console.error(
      `foreground-wait: launch failed: the runner had not started the command within ${startBudgetMs / 1000}s`,
    );
  } else if (witnessed) {
    console.error(
      "foreground-wait: launch failed: the runner started the command as the start budget ran out; both were ended",
    );
  } else {
    console.error(
      "foreground-wait: launch failed: the runner had not started the command within the start budget, and ending it could not be confirmed; check the process table before relaunching",
    );
  }
  return 1;
}

/**
 * The runner did not answer. Freeze it, capture its tree with identities, end
 * it and then what was captured. With no capture the runner is resumed, not
 * killed: it is the only anchor to a command it may have started.
 */
async function endUnansweringRunner(
  runner: Runner,
  progress: RunnerProgress,
): Promise<{ witnessed: boolean; started: boolean }> {
  const pid = runner.pid;
  const exited = () => runner.exitCode !== null || runner.signalCode !== null;
  const gone = new Promise<boolean>((resolve) => {
    if (exited()) return resolve(true);
    const timer = setTimeout(() => resolve(false), CLEANUP_MS);
    runner.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  // Without a freeze the runner may spawn the command after a capture, so
  // nothing can be ended safely: leave the runner as the command's supervisor
  // (it checks the cancel request again after it spawns) and report the
  // uncertainty. An exited runner no longer proves who owns its pid.
  const freeze = pid !== undefined && process.platform !== "win32";
  if (!freeze || exited()) return { witnessed: false, started: false };
  runner.kill("SIGSTOP");
  const tree = await progress.captureRunnerTree();
  if (tree === null || exited()) {
    if (!exited()) runner.kill("SIGCONT");
    return { witnessed: false, started: false };
  }
  runner.kill("SIGKILL");
  const runnerGone = await gone;
  const ended = await progress.endCaptured(tree, pid as number);
  return {
    witnessed: runnerGone && ended !== "unconfirmed",
    started: ended !== "none",
  };
}
