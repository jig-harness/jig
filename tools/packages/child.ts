// Scope: running one child process as the transient root of its own process
// tree, with the repository's deadline and cleanup, and reading its output.
import { timeoutSec } from "../../lib/bounded-shell.ts";
import {
  readBounded,
  settleRooted,
  spawnRooted,
  type TreeEnder,
} from "../../lib/tree-root.ts";

/** A child process's output, its end, and how it ended. */
export interface ChildRun {
  stdout: string;
  stderr: string;
  output: string;
  code: number;
  /** A status arrived and both streams were read to their end. */
  reported: boolean;
  timedOut: boolean;
  timeoutMs: number;
}

/** Signal the process group `pgid`; why that failed, unless it is gone. */
function signalGroup(pgid: number, signal: NodeJS.Signals): string | undefined {
  try {
    process.kill(-pgid, signal);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ESRCH")
      return undefined;
    return `signalling process group ${pgid} failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Total time allowed to discover and stop descendant process groups before
 * delivering the final signal, in ms. Bounded so an outer shutdown grace
 * cannot expire mid-cleanup and leave already-stopped groups without the final
 * signal.
 */
export const CLEANUP_BUDGET_MS = 5_000;

/**
 * Every process's pid, parent and group now, or why the processes could not be
 * listed. Read here rather than through the plugin's process table, whose
 * imports would all join the packages' cache key.
 */
function listProcesses(timeoutMs: number): number[][] | string {
  try {
    const listed = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,pgid="], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    if (!listed.success) {
      const stderr = listed.stderr.toString().trim();
      const status =
        listed.exitCode !== null
          ? `exited ${listed.exitCode}`
          : listed.signalCode !== null
            ? `stopped by ${listed.signalCode}`
            : "did not finish";
      return stderr ? `ps ${status}: ${stderr}` : `ps ${status}`;
    }
    return listed.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
  } catch (error) {
    // No `ps` to run: the caller still ends the groups it knows, and says so.
    return `ps could not start: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * The process groups of `pid` and its descendants now, or why the processes
 * could not be listed.
 */
function descendantGroups(
  pid: number,
  timeoutMs: number,
): Set<number> | string {
  const rows = listProcesses(timeoutMs);
  if (typeof rows === "string") return rows;
  const tree = new Set([pid]);
  // A set also visits what is added while it is walked.
  for (const parent of tree)
    for (const [child, ppid] of rows)
      if (ppid === parent && child !== undefined) tree.add(child);
  const groups = new Set<number>();
  for (const [member, , pgid] of rows)
    if (member !== undefined && tree.has(member) && pgid) groups.add(pgid);
  return groups;
}

/**
 * End the POSIX tree rooted at `pid` with every process group its descendants
 * lead: Turborepo starts each task in a group of its own, which a signal to
 * the root's group does not reach. Each group is stopped as it is found, so
 * none starts another process between the listing and the kill. Discovery
 * shares one total budget (`budgetMs`) so repeated or slow `ps` calls cannot
 * outlive a caller's shutdown grace and leave stopped groups alive.
 */
export function endWithDescendantGroups(
  pid: number,
  signal: NodeJS.Signals,
  budgetMs = CLEANUP_BUDGET_MS,
): string | undefined {
  const deadline = performance.now() + budgetMs;
  const groups = new Set<number>();
  let found = [pid];
  const failures: string[] = [];
  const send = (pgid: number, sent: NodeJS.Signals): void => {
    const failure = signalGroup(pgid, sent);
    if (failure !== undefined) failures.push(failure);
  };
  try {
    while (found.length > 0) {
      for (const pgid of found) {
        groups.add(pgid);
        send(pgid, "SIGSTOP");
      }
      const remainingMs = Math.floor(deadline - performance.now());
      if (remainingMs <= 0) {
        failures.push(`descendant discovery timed out after ${budgetMs} ms`);
        break;
      }
      const now = descendantGroups(pid, remainingMs);
      if (typeof now === "string") {
        failures.push(`descendants could not be listed: ${now}`);
        break;
      }
      found = [...now].filter((pgid) => !groups.has(pgid));
    }
  } finally {
    for (const pgid of groups) {
      send(pgid, signal);
      if (signal !== "SIGKILL") send(pgid, "SIGCONT");
    }
  }
  return failures.length > 0 ? failures.join("; ") : undefined;
}

/** Run `argv` with `JIG_COMMAND_TIMEOUT_SEC`, end its tree, and read its output. */
export async function runRooted(
  argv: string[],
  options: {
    cwd: string;
    env?: Record<string, string | undefined>;
    /** The deadline in seconds, in place of `JIG_COMMAND_TIMEOUT_SEC`. */
    timeoutSec?: number;
  },
): Promise<ChildRun> {
  const seconds = options.timeoutSec ?? timeoutSec();
  // Once the command has reported, only its own group is left to end.
  let commandEnded = false;
  const endTree: TreeEnder = (pid, signal) =>
    commandEnded
      ? signalGroup(pid, signal)
      : endWithDescendantGroups(pid, signal);
  const tree = spawnRooted(argv, {
    cwd: options.cwd,
    ...(options.env === undefined ? {} : { env: options.env }),
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: seconds,
    // Windows ends descendants by parent, whatever their group.
    ...(process.platform === "win32" ? {} : { endTree }),
  });
  // Observe the report before settleRooted ends the root's group.
  void tree.ended.then(() => {
    commandEnded = true;
  });
  // The tree's root holds the pipes until bounded cleanup ends it, so keep
  // reading from spawn and start the drain grace only after cleanup settles.
  const settled = settleRooted(tree);
  const [stdout, stderr, { end, rootGone, cleanupError, timedOut }] =
    await Promise.all([
      readBounded(tree.child.stdout, settled),
      readBounded(tree.child.stderr, settled),
      settled,
    ]);
  tree.release();
  const errors =
    timedOut && cleanupError !== undefined
      ? `${stderr.text}\nprocesses may still be running: ${cleanupError}\n`
      : stderr.text;
  return {
    stdout: stdout.text,
    stderr: errors,
    output: `${stdout.text}${errors}`,
    code: end.code,
    // Output cut short or failed tree cleanup can hide a file or a task, so it is no result.
    reported:
      end.reported &&
      rootGone &&
      cleanupError === undefined &&
      stdout.complete &&
      stderr.complete,
    timedOut,
    timeoutMs: seconds * 1000,
  };
}
