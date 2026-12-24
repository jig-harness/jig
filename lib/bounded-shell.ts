#!/usr/bin/env bun
/**
 * A shell command run with a deadline. Bun's shell neither times out nor can
 * be cancelled, and it throws, rather than exits, on a command it cannot
 * parse; a gate that awaits it in-process therefore hangs on a check that
 * never ends and stops at the first unparsable one. So the command runs in a
 * child Bun process of its own (this file, run as a script), and
 * `spawnRooted` owns that child's whole tree: it ends it when the command
 * finishes, when the deadline passes, or when this process is signalled.
 * `spawnRooted` also owns the deadline, which it validates before it spawns
 * the tree, and `readWithin` says whether a stream was read to its end.
 * A command that cannot be parsed exits `CANNOT_PARSE` with
 * `CANNOT_PARSE_MARK` on stderr; one that parses but whose `bun exec` cannot
 * start exits `LAUNCH_FAILED` without that mark. On every platform the child
 * runs the command through `bun exec`, which streams its output rather than
 * keeping it, so no process holds more of it than the caller keeps while
 * `spawnRooted` stays the process-tree root.
 */
import { $ } from "bun";
import { cli } from "./cli.ts";
import { readWithin, settleRooted, spawnRooted } from "./tree-root.ts";

/** A setting or argument the caller supplied that cannot be used. */
class InputError extends Error {}

/** The child's exit code, and the start of its stderr line, for an unparsable command. */
const CANNOT_PARSE = 126;
const CANNOT_PARSE_MARK = "bun: cannot parse the command: ";
/** The child's exit code when the command parsed but `bun exec` could not start. */
const LAUNCH_FAILED = 127;

/** The seconds a command may run when the caller sets no deadline. */
const DEFAULT_TIMEOUT_SEC = 1800;
/** How much of each stream is kept for the caller; the rest is shown, not kept. */
export const KEEP_BYTES = 64 * 1024;

/** The deadline from `$JIG_COMMAND_TIMEOUT_SEC`, a positive number of seconds. */
export function timeoutSec(env = process.env): number {
  const raw = env.JIG_COMMAND_TIMEOUT_SEC;
  if (raw === undefined || raw === "") return DEFAULT_TIMEOUT_SEC;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0)
    throw new InputError(
      `JIG_COMMAND_TIMEOUT_SEC must be a positive number of seconds, not "${raw}"`,
    );
  return value;
}

export interface ShellResult {
  /** The command's exit code; -1 when it was killed. */
  exitCode: number;
  /** The last bytes of its output, at most 64 KiB of each. */
  stdout: string;
  stderr: string;
  /** More output came than was kept: `stdout`/`stderr` is only its tail. */
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /**
   * The read was cut off at the grace after the command ended, or the stream
   * errored, so the output is not complete and cannot be read as a
   * measurement.
   */
  incomplete: boolean;
  timedOut: boolean;
  /** The shell could not parse the command, so it never started. */
  cannotParse: boolean;
  /** Why whole-tree cleanup failed, when it did. */
  cleanupError?: string | undefined;
}

/** A stream read to its end, or to the bound after its command ended: its last `KEEP_BYTES`. */
export interface Drained {
  text: string;
  truncated: boolean;
  complete: boolean;
}

/**
 * Read `stream` until it ends, or a short grace after `ended` settles,
 * keeping only its last `KEEP_BYTES`; `echo` sees every chunk as it arrives.
 */
export async function drain(
  stream: ReadableStream<Uint8Array>,
  ended: Promise<unknown>,
  echo?: (chunk: Uint8Array) => void,
): Promise<Drained> {
  let kept = new Uint8Array(0);
  let truncated = false;
  const complete = await readWithin(stream, ended, (chunk) => {
    echo?.(chunk);
    const joined = new Uint8Array(kept.length + chunk.length);
    joined.set(kept);
    joined.set(chunk, kept.length);
    if (joined.length > KEEP_BYTES) truncated = true;
    kept = truncated ? joined.slice(-KEEP_BYTES) : joined;
  });
  return { text: new TextDecoder().decode(kept), truncated, complete };
}

/**
 * Run an argument vector directly or a string through Bun's shell from
 * `cwd`, killed with its descendants
 * once `timeoutSec` passes, and its output read until a short grace after it
 * ends: a descendant that detached itself is outside the tree and can still
 * hold the pipes. With `echo`, its output is shown as it runs. `env`
 * replaces the inherited environment.
 */
export async function runShell(
  command: string | string[],
  {
    cwd,
    timeoutSec: seconds = timeoutSec(),
    echo = false,
    env,
  }: {
    cwd: string;
    timeoutSec?: number;
    echo?: boolean;
    env?: Record<string, string | undefined> | undefined;
  },
): Promise<ShellResult> {
  const argv =
    typeof command === "string"
      ? [process.execPath, import.meta.path, command]
      : command;
  const root = spawnRooted(argv, {
    cwd,
    ...(env ? { env } : {}),
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: seconds,
  });
  const { child } = root;
  // End the tree as soon as the command finishes and wait for bounded cleanup
  // before starting the pipes' drain grace, while keeping reads active from
  // spawn to avoid pipe backpressure.
  const settled = settleRooted(root);
  const output = Promise.all([
    drain(
      child.stdout,
      settled,
      echo ? (c) => process.stdout.write(c) : undefined,
    ),
    drain(
      child.stderr,
      settled,
      echo ? (c) => process.stderr.write(c) : undefined,
    ),
  ]);
  const [{ end, rootGone, cleanupError, timedOut }, [stdout, stderr]] =
    await Promise.all([settled, output]);
  root.release();
  // A root that outlived its end stays owned until it exits, so this process's
  // signals still reach it; its result is not read as the command's. Tree
  // cleanup failure is tracked separately from shim exit so a failed Windows
  // `taskkill` fails closed even when the fallback terminates the shim.
  const killed =
    timedOut || !end.reported || !rootGone || cleanupError !== undefined;
  const stderrText =
    cleanupError !== undefined
      ? `${stderr.text}${stderr.text && !stderr.text.endsWith("\n") ? "\n" : ""}process tree cleanup failed: ${cleanupError}\n`
      : stderr.text;
  return {
    exitCode: killed ? -1 : end.code,
    stdout: stdout.text,
    stderr: stderrText,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    incomplete: !stdout.complete || !stderr.complete,
    timedOut,
    cannotParse:
      end.code === CANNOT_PARSE && stderr.text.includes(CANNOT_PARSE_MARK),
    cleanupError,
  };
}

/** Run the command and exit with it: `spawnRooted` owns the tree around it. */
async function main(command: string): Promise<number> {
  try {
    // Building the shell promise parses the command without running it.
    void $`${{ raw: command }}`.nothrow();
  } catch (error) {
    console.error(`${CANNOT_PARSE_MARK}${errorText(error)}`);
    return CANNOT_PARSE;
  }
  try {
    // Bun's `$` API keeps all of a command's output in memory until it ends;
    // `bun exec` runs the same shell and streams stdout and stderr instead
    // while `spawnRooted` (`lib/tree-root.ts`) stays the process-tree root.
    return await Bun.spawn([process.execPath, "exec", command], {
      stdio: ["ignore", "inherit", "inherit"],
    }).exited;
  } catch (error) {
    // A shell that parsed but could not start is not a parse failure.
    console.error(
      `bounded-shell: bun exec could not start: ${errorText(error)}`,
    );
    return LAUNCH_FAILED;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) cli(() => main(process.argv[2] ?? ""));
