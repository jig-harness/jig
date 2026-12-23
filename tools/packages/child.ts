// Scope: running one child process as the transient root of its own process
// tree, with the repository's deadline and cleanup, and reading its output.
import { timeoutSec } from "../../lib/bounded-shell.ts";
import { readBounded, settleRooted, spawnRooted } from "../../lib/tree-root.ts";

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
  const tree = spawnRooted(argv, {
    cwd: options.cwd,
    ...(options.env === undefined ? {} : { env: options.env }),
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: seconds,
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
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    output: `${stdout.text}${stderr.text}`,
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
