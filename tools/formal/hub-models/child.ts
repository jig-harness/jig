import { spawnRooted } from "../../../lib/tree-root.ts";

/** A long-lived child (a server) that the caller ends. */
export function startChild(
  argv: string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutSec: number;
  },
): { pid: number; stop: () => void; exited: Promise<unknown> } {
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
    pid: tree.child.pid,
    stop: () => {
      tree.end("SIGKILL");
      void tree.ended.finally(() => tree.release());
    },
    exited: tree.ended,
  };
}
