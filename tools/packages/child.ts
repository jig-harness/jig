// Scope: running one child process as the transient root of its own process
// tree, with the repository's deadline and cleanup, and reading its output.
import { timeoutSec } from "../../lib/bounded-shell.ts";
import { readBounded, spawnRooted } from "../../lib/tree-root.ts";

/** A child process's output, its end, and how it ended. */
export interface ChildRun {
  stdout: string;
  stderr: string;
  output: string;
  code: number;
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
  },
): Promise<ChildRun> {
  const seconds = timeoutSec();
  const tree = spawnRooted(argv, {
    cwd: options.cwd,
    ...(options.env === undefined ? {} : { env: options.env }),
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: seconds,
  });
  const [stdout, stderr] = await Promise.all([
    readBounded(tree.child.stdout, tree.ended),
    readBounded(tree.child.stderr, tree.ended),
  ]);
  const ended = await tree.ended;
  const timedOut = tree.timedOut();
  tree.end("SIGKILL");
  tree.release();
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    output: `${stdout.text}${stderr.text}`,
    code: ended.code,
    reported: ended.reported,
    timedOut,
    timeoutMs: seconds * 1000,
  };
}
