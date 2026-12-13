#!/usr/bin/env bun
/**
 * A command run as the transient root of its process tree.
 *
 * Windows has no process groups, and `taskkill /T` finds a tree by the parent
 * links of its root: it cannot reach the descendants of a process that has
 * exited. So a caller that pipes a command's output cannot end the tree after
 * the command ends, and a descendant that inherited those pipes keeps the
 * caller's read pending, which never completes. On POSIX the caller's process
 * group ends the tree whether the leader is alive or not, and needs none of
 * this. So on Windows a caller runs its command through this file, which runs
 * the command as its child, reports the child's exit code over IPC, and stays
 * alive as the tree's root until the caller ends the tree. `spawnRooted` does
 * that and `endTree` ends the tree, so the two callers share one mechanism.
 */
import { cli } from "./cli.ts";
import { isRecord } from "./record.ts";

const POSIX = process.platform !== "win32";

export interface Ended {
  /** The command's exit code, or the process's own when it was killed. */
  code: number;
  /** False when the process ended before it reported the command's code. */
  reported: boolean;
}

/**
 * End the tree rooted at `pid`: its process group on POSIX, `taskkill /T` on
 * Windows, which reaches a tree whose root is still alive.
 */
export function endTree(pid: number, signal: NodeJS.Signals): void {
  if (!POSIX) {
    // A tree already gone is the outcome wanted, so the result is not read.
    Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"]);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Spawn `argv` so that `endTree` has a live root to end the tree by on every
 * platform, including after the command exits: the command itself on POSIX,
 * this file as its parent on Windows. The caller ends the tree once `ended`
 * settles, and reads the pipes only after it has.
 */
export function spawnRooted<
  const Out extends "pipe" | "inherit",
  const Err extends "pipe" | "inherit",
>(
  argv: string[],
  options: {
    cwd: string;
    env?: Record<string, string | undefined>;
    stdout: Out;
    stderr: Err;
  },
): { child: Bun.Subprocess<"ignore", Out, Err>; ended: Promise<Ended> } {
  if (POSIX) {
    const child = Bun.spawn(argv, {
      ...options,
      stdin: "ignore",
      detached: true,
    }) as Bun.Subprocess<"ignore", Out, Err>;
    return {
      child,
      ended: child.exited.then((code) => ({ code, reported: true })),
    };
  }
  const report = Promise.withResolvers<number>();
  const child = Bun.spawn([process.execPath, import.meta.path, ...argv], {
    ...options,
    stdin: "ignore",
    detached: false,
    ipc: (message: unknown) => {
      if (isRecord(message) && typeof message.exitCode === "number")
        report.resolve(message.exitCode);
    },
  }) as Bun.Subprocess<"ignore", Out, Err>;
  return {
    child,
    ended: Promise.race([
      report.promise.then((code) => ({ code, reported: true })),
      child.exited.then((code) => ({ code, reported: false })),
    ]),
  };
}

/** A command line this script cannot run. */
class UsageError extends Error {}

/** Run the command, report its code, and stay the tree's root until it is ended. */
async function main(argv: string[]): Promise<number> {
  if (argv.length === 0) throw new UsageError("a command is required");
  const child = Bun.spawn(argv, { stdio: ["ignore", "inherit", "inherit"] });
  const code = await child.exited;
  // Without a caller to report to, this process is the command: it ends with it.
  if (!process.send) return code;
  process.send({ exitCode: code });
  // Stay alive as the tree's root until the caller ends the tree, or leaves.
  const alive = setInterval(() => undefined, 60_000);
  process.on("disconnect", () => clearInterval(alive));
  return code;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
