import { readBounded, spawnRooted } from "../../../lib/tree-root.ts";

/** A child's output and how it ended. */
export interface ChildResult {
  readonly output: string;
  /** The exit code, or null when the command could not report one. */
  readonly code: number | null;
  readonly timedOut: boolean;
  /** A status arrived and both streams were read to their end. */
  readonly reported: boolean;
  /** The command could not be started (for example, the program is absent). */
  readonly startError?: string;
}

/** Run `argv` under its own deadline, end its whole process tree, read its output. */
export async function runChild(
  argv: string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutSec: number;
  },
): Promise<ChildResult> {
  const tree = spawnRooted(argv, {
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: options.timeoutSec,
  });
  let timedOut = false;
  const finished = tree.ended.then((end) => {
    timedOut = tree.timedOut();
    tree.end("SIGKILL");
    return end;
  });
  const [stdout, stderr, ended] = await Promise.all([
    readBounded(tree.child.stdout, finished),
    readBounded(tree.child.stderr, finished),
    finished,
  ]);
  tree.release();
  return {
    output: `${stdout.text}${stderr.text}`,
    code: ended.reported ? ended.code : null,
    timedOut,
    reported: ended.reported && stdout.complete && stderr.complete,
    ...(ended.startError === undefined
      ? {}
      : { startError: ended.startError.message }),
  };
}

/** A long-lived child (a server) that the caller ends. */
export function startChild(
  argv: string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutSec: number;
  },
): { stop: () => void; exited: Promise<unknown> } {
  const tree = spawnRooted(argv, {
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: options.timeoutSec,
  });
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    for (;;) if ((await reader.read()).done) return;
  };
  void drain(tree.child.stdout).catch(() => undefined);
  void drain(tree.child.stderr).catch(() => undefined);
  return {
    stop: () => {
      tree.end("SIGKILL");
      void tree.ended.finally(() => tree.release());
    },
    exited: tree.ended,
  };
}
