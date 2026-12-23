/**
 * Start the level-1 loop in its own session and wait, within the arm's
 * confirmation window, until it holds the pull request and was admitted on
 * its ledger, or ended first. A loop that ended is reported with its exit
 * code and the last lines it printed.
 */
import { sleep } from "../../../../../../../plugin/shared/drive/cli.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import { startDetachedDrive } from "../detached-drive.ts";
import { outputTail } from "../detached-output.ts";
import { liveLocalLoop } from "../state/local-loops.ts";

/** What `drive-local.ts --detach` prints. */
export interface LocalLaunch {
  status: "armed" | "already-live" | "finished" | "unconfirmed" | "failed";
  reason: string;
  pid: number | null;
  /** The console file of the launch; `null` when this call started none. */
  log: string | null;
  /** The last lines the loop printed, when it is not confirmed running. */
  tail: string[];
}

type Answer = { report: LocalLaunch; exit: number };

export async function launchLocalLoop(launch: {
  pr: string;
  argv: string[];
  cwd: string;
  stateDir: string;
  confirmMs: number;
}): Promise<Answer> {
  const { pr, stateDir } = launch;
  const held = liveLocalLoop(stateDir, pr);
  if (held !== null)
    return {
      report: {
        status: "already-live",
        reason: "a local loop already holds the pull request",
        pid: held.lease.pid,
        log: null,
        tail: [],
      },
      exit: 0,
    };
  const started = await startDetachedDrive(launch.argv, launch.cwd, pr);
  if (!started.ok)
    return {
      report: {
        status: "failed",
        reason: started.reason,
        pid: null,
        log: null,
        tail: [],
      },
      exit: 1,
    };
  const { child, output, from } = started;
  const answer = (
    status: LocalLaunch["status"],
    reason: string,
    exit = 0,
  ): Answer => ({
    report: {
      status,
      reason,
      pid: child.pid,
      log: output,
      tail: status === "armed" ? [] : outputTail(output, from),
    },
    exit,
  });
  const deadline = currentMs() + launch.confirmMs;
  for (;;) {
    if (child.exitCode === 0)
      return answer("finished", "the local loop already ended with exit 0");
    if (child.exitCode !== null || child.signalCode !== null)
      return answer(
        "failed",
        `the local loop ended with ${child.signalCode ?? `exit ${child.exitCode}`}`,
        child.exitCode ?? 1,
      );
    const loop = liveLocalLoop(stateDir, pr);
    if (loop?.admitted === true && loop.lease.pid === child.pid)
      return answer("armed", "the local loop holds the pull request");
    if (currentMs() >= deadline)
      return answer(
        "unconfirmed",
        `started local loop PID ${child.pid}, but it has not been admitted yet`,
      );
    await sleep(0.25);
  }
}
