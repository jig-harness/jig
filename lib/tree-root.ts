#!/usr/bin/env bun
/**
 * A command run as the transient root of its process tree, owned by the caller
 * that spawned it.
 *
 * The problem it closes. A caller ends a command's whole tree when the command
 * finishes, when its deadline passes, or when the caller is itself signalled
 * (Ctrl-C in a gate run). One mechanism settles all three, in one place: the
 * `Rooted` handle `spawnRooted` returns. The command runs as a child of this
 * file, which reports the command's exit code over IPC and stays alive as the
 * tree's root until the caller ends it. On POSIX that root leads a process
 * group of its own; on Windows it is the parent `taskkill /T` finds the tree
 * by, since Windows cannot reach the descendants of a process that has exited.
 *
 * Why one root on every platform. A tree whose root is the command itself
 * cannot be reached once the command has exited, so the caller has to signal a
 * numeric pid by then: Windows cannot reach the tree at all, and on POSIX that
 * pid may have been reaped and handed to another process by the time the
 * caller signals its group. A root owned here from the spawn to the caller's
 * own `end` cannot be anybody else's, so `end` signals this tree and no
 * other process's.
 *
 * Every boundary of the tree's life is settled here, so no caller re-derives
 * one: `spawnRooted` validates the deadline before it spawns anything and
 * arms it, a signal to this process ends every live root before it is
 * re-raised, and `readWithin` says whether a stream was read to its end, so a
 * read cut off at the grace is never read as a complete output.
 *
 * A descendant can detach itself into a group of its own, outside the tree
 * `end` ends, and still inherit the pipes: so `readWithin` reads them only
 * until a short grace after the command ends, then closes the read end, and no
 * descendant can hold the caller's read past it.
 */
import { cli } from "./cli.ts";
import { isRecord } from "./record.ts";

const POSIX = process.platform !== "win32";

/** How long a tree's descendants may take to exit once it is ended, in ms. */
const KILL_GRACE_MS = 2_000;

/** A deadline a caller supplied that cannot be used. */
class DeadlineError extends Error {}

/** Why the tree root could not start the command at all. */
export interface StartError {
  /** The start error's code, such as `ENOENT` for a missing executable. */
  code?: string | undefined;
  message: string;
}

export interface Ended {
  /** The command's exit code, or the process's own when it was killed. */
  code: number;
  /** The signal that stopped the command, when the root saw one end it; `code` is then 128 plus its number. */
  signalCode?: string | undefined;
  /** False when the process ended before it reported the command's code. */
  reported: boolean;
  /** Set when the tree root could not start the command, so it never ran. */
  startError?: StartError | undefined;
}

interface OwnedTree {
  child: Bun.Subprocess<"ignore", "pipe" | "inherit", "pipe" | "inherit">;
  endTree: TreeEnder;
  cleanupError?: string | undefined;
  /** The in-flight asynchronous cleanup attempt, cleared once it settles. */
  ending?: Promise<void> | undefined;
}

/**
 * The trees this process owns: tracked by handle so a root that exits after
 * `release()` is still dropped when its child exits, preventing a later signal
 * from reaching a reused PID.
 */
const live = new Set<OwnedTree>();

/** Number of live process trees still owned by this process. */
export function ownedTreeCount(): number {
  return live.size;
}

/** Whether `child` has exited, so its pid may already be another process's. */
const exited = (
  child: Bun.Subprocess<"ignore", "pipe" | "inherit", "pipe" | "inherit">,
) => child.exitCode !== null || child.signalCode !== null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Result of running Windows `taskkill` against a tree root. */
export interface TaskkillResult {
  success: boolean;
  exitCode?: number | null | undefined;
  stderr?: string | undefined;
}

/** Function that ends a process tree; returns an error message when cleanup failed. */
export type TreeEnder = (
  pid: number,
  signal: NodeJS.Signals,
) => string | undefined | Promise<string | undefined>;

/** How long `taskkill` may take to end a tree before the caller moves on. */
const TASKKILL_TIMEOUT_MS = 10_000;

async function runTaskkillAsync(pid: number): Promise<TaskkillResult> {
  const child = Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, TASKKILL_TIMEOUT_MS);
  try {
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      readBounded(child.stderr, child.exited),
    ]);
    return {
      success: !timedOut && exitCode === 0,
      exitCode: timedOut ? null : exitCode,
      stderr: stderr.text.trim(),
    };
  } finally {
    clearTimeout(timer);
  }
}

function killShimFallback(pid: number): void {
  process.kill(pid, "SIGKILL");
}

/**
 * End the Windows tree rooted at `pid` with `taskkill /T /F`. If `taskkill`
 * cannot start or fails, fall back to terminating the root shim directly and
 * return the failure reason so callers fail closed even if the shim exits
 * while descendants may still be running.
 */
export async function endWindowsTree(
  pid: number,
  runTaskkill: (
    pid: number,
  ) => TaskkillResult | Promise<TaskkillResult> = runTaskkillAsync,
  killPid: (pid: number) => void = killShimFallback,
): Promise<string | undefined> {
  let failure: string;
  try {
    const result = await runTaskkill(pid);
    if (result.success) return undefined;
    const detail = result.stderr ? `: ${result.stderr}` : "";
    failure = `taskkill exited ${result.exitCode ?? "unknown"}${detail}`;
  } catch (error) {
    failure = `taskkill could not start: ${errorMessage(error)}`;
  }
  // A taskkill that could not start, failed, or timed out still leaves the
  // root shim alive: terminate it best-effort, but report the tree-cleanup
  // failure separately so callers never treat shim exit as whole-tree cleanup.
  try {
    killPid(pid);
  } catch {
    // Already gone: the best-effort fallback still leaves `failure` reported.
  }
  return failure;
}

function endPosixTree(pid: number, signal: NodeJS.Signals): string | undefined {
  try {
    process.kill(-pid, signal);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ESRCH")
      return undefined;
    return `signalling process group -${pid} failed: ${errorMessage(error)}`;
  }
}

/**
 * End the tree rooted at `pid`: its process group on POSIX, `taskkill /T` on
 * Windows, which reaches a tree whose root is still alive. Returns an error
 * message when whole-tree cleanup failed, and never throws.
 */
function endPlatformTree(
  pid: number,
  signal: NodeJS.Signals,
): string | undefined | Promise<string | undefined> {
  return POSIX ? endPosixTree(pid, signal) : endWindowsTree(pid);
}

/** End an owned tree if it is still live and its root has not exited. */
function endOwned(entry: OwnedTree, signal: NodeJS.Signals): void {
  if (entry.ending !== undefined || !live.has(entry) || exited(entry.child))
    return;
  const record = (failure: string | undefined): void => {
    if (failure !== undefined) entry.cleanupError ??= failure;
  };
  const fail = (error: unknown): void => {
    entry.cleanupError ??= `tree cleanup threw: ${errorMessage(error)}`;
  };
  try {
    const failure = entry.endTree(entry.child.pid, signal);
    if (failure instanceof Promise) {
      // Keep a late rejection handled if the timeout wins the race first.
      void failure.catch(() => undefined);
      // The helper has its own deadline, plus a grace to finish draining its
      // diagnostics. Leave another grace for delivery of the helper's exit.
      const timeout = Promise.withResolvers<string>();
      const stop = afterGrace(
        TASKKILL_TIMEOUT_MS + DRAIN_GRACE_MS + KILL_GRACE_MS,
        () => timeout.resolve("tree cleanup did not finish in time"),
      );
      const pending = Promise.race([failure, timeout.promise])
        .then(record, fail)
        .finally(() => {
          stop();
          if (entry.ending === pending) entry.ending = undefined;
        });
      entry.ending = pending;
    } else record(failure);
  } catch (error) {
    fail(error);
  }
}

let forwarding = false;
/**
 * A signal to this process is passed on to every tree it owns, then re-raised:
 * a tree is started in a group of its own, so the terminal's signal never
 * reaches it on its own. Asynchronous cleanups settle within their bound
 * before the signal is re-raised so shutdown does not cut them off.
 */
function forwardSignals(): void {
  if (forwarding) return;
  forwarding = true;
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const handler = () => {
      if (stopping) return;
      stopping = true;
      const reraise = () => {
        process.removeListener(signal, handler);
        process.kill(process.pid, signal);
      };
      const ended = new Set<OwnedTree>();
      const startPending = (): Promise<void>[] => {
        const pending: Promise<void>[] = [];
        for (const entry of [...live]) {
          if (ended.has(entry)) continue;
          ended.add(entry);
          endOwned(entry, "SIGKILL");
          if (entry.ending !== undefined) pending.push(entry.ending);
        }
        return pending;
      };
      const first = startPending();
      if (first.length === 0) {
        reraise();
        return;
      }
      void (async () => {
        let pending = first;
        while (pending.length > 0) {
          await Promise.all(pending);
          pending = startPending();
        }
      })().finally(reraise);
    };
    process.on(signal, handler);
  }
}

/** A command's tree, which only its own caller ends. */
export interface Rooted<
  Out extends "pipe" | "inherit",
  Err extends "pipe" | "inherit",
> {
  child: Bun.Subprocess<"ignore", Out, Err>;
  /**
   * The command's end, read from the tree's root; unreported when the
   * deadline's kill could not end the root within its grace.
   */
  ended: Promise<Ended>;
  /** The deadline ended the tree before the command did. */
  timedOut(): boolean;
  /** End the tree this handle owns, and no other process's. */
  end(signal: NodeJS.Signals): void;
  /**
   * Whether the tree's root has exited. Waits for the bounded cleanup
   * result first, then gives the root up to `KILL_GRACE_MS` to exit.
   */
  rootExited(): Promise<boolean>;
  /**
   * Non-empty when whole-tree cleanup failed (for example, Windows `taskkill`
   * failed or could not start), reported separately from `rootExited()`.
   */
  cleanupError(): string | undefined;
  /**
   * Stop the tree's timers, and stop owning it once its root has exited. A
   * root still alive stays owned until it exits, so a signal to this process
   * still ends it and its PID is dropped as soon as it actually exits.
   */
  release(): void;
}

/** How often a grace lets pending output and exits be delivered. */
export const GRACE_TURN_MS = 100;

/**
 * Call `expire` after `ms` in which this thread could have seen what it is
 * waiting for, and return the function that stops the wait. A caller can
 * block the thread for longer than the whole grace, and a single timer would
 * then fire before the output or the exit that arrived meanwhile is
 * delivered. The grace is counted in short turns instead, each started by the
 * one before, so the event loop delivers what is pending between any two.
 * One turn more than `ms` holds follows the last, for what arrived while that
 * one was blocked. Every turn counts, however late, so the wait always ends.
 */
export function afterGrace(ms: number, expire: () => void): () => void {
  let left = Math.ceil(ms / GRACE_TURN_MS) + 1;
  let timer: ReturnType<typeof setTimeout>;
  const turn = (): void => {
    timer = setTimeout(() => {
      left -= 1;
      if (left > 0) turn();
      else expire();
    }, GRACE_TURN_MS);
  };
  turn();
  return () => clearTimeout(timer);
}

/**
 * Spawn `argv` as the transient root of its own process tree, and return the
 * handle that owns it. `timeoutSec` is the deadline, validated before
 * anything is spawned, so an unusable deadline never leaves a tree with no
 * timer to end it. Pipe readers start at spawn to avoid backpressure and use
 * `settleRooted` as their drain boundary so the drain grace begins only after
 * bounded cleanup has had its chance to close the pipes.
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
    timeoutSec: number;
    endTree?: TreeEnder | undefined;
  },
): Rooted<Out, Err> {
  const {
    timeoutSec: seconds,
    endTree = endPlatformTree,
    ...spawned
  } = options;
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new DeadlineError(
      `a command's deadline must be a positive number of seconds, not ${seconds}`,
    );
  forwardSignals();
  const report = Promise.withResolvers<
    | { exitCode: number; signalCode?: string | undefined }
    | { startError: StartError }
  >();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const child = Bun.spawn([process.execPath, import.meta.path, ...argv], {
    ...spawned,
    stdin: "ignore",
    detached: POSIX,
    ipc: (message: unknown) => {
      if (!isRecord(message)) return;
      if (typeof message.exitCode === "number") {
        clearTimeout(timer);
        report.resolve({
          exitCode: message.exitCode,
          signalCode:
            typeof message.signalCode === "string"
              ? message.signalCode
              : undefined,
        });
      } else if (
        isRecord(message.startError) &&
        typeof message.startError.message === "string"
      ) {
        clearTimeout(timer);
        report.resolve({
          startError: {
            code:
              typeof message.startError.code === "string"
                ? message.startError.code
                : undefined,
            message: message.startError.message,
          },
        });
      }
    },
  }) as Bun.Subprocess<"ignore", Out, Err>;
  const entry: OwnedTree = { child, endTree };
  live.add(entry);
  let timedOut = false;
  let abandon: ReturnType<typeof setTimeout> | undefined;
  void child.exited.finally(() => {
    clearTimeout(timer);
    live.delete(entry);
    clearTimeout(abandon);
  });
  // The deadline ends the tree in one hard-kill step: a softer signal first
  // could end the root while a descendant that ignores it stays in the group,
  // and once the root has exited its group is no longer signalled. A root the
  // kill leaves alive settles `ended` as unreported after the grace, so no
  // caller waits on a hung command forever, and stays owned until it exits.
  const abandoned = Promise.withResolvers<Ended>();
  timer = setTimeout(() => {
    timedOut = true;
    endOwned(entry, "SIGKILL");
    if (live.has(entry) && !exited(child))
      abandon = setTimeout(
        () => abandoned.resolve({ code: 1, reported: false }),
        KILL_GRACE_MS,
      );
  }, seconds * 1000);
  return {
    child,
    ended: Promise.race([
      abandoned.promise,
      report.promise.then((message) =>
        "exitCode" in message
          ? {
              code: message.exitCode,
              signalCode: message.signalCode,
              reported: true,
            }
          : {
              code: 127,
              reported: false,
              startError: message.startError,
            },
      ),
      child.exited.then((code) => ({ code, reported: false })),
    ]),
    timedOut: () => timedOut,
    end: (signal) => {
      // A tree whose root has already exited is not signalled: its pid may
      // already be another process's.
      endOwned(entry, signal);
    },
    rootExited: async () => {
      while (entry.ending !== undefined) await entry.ending;
      if (exited(child)) return true;
      let stop: (() => void) | undefined;
      try {
        return await Promise.race([
          child.exited.then(() => true),
          new Promise<boolean>((settle) => {
            stop = afterGrace(KILL_GRACE_MS, () => settle(false));
          }),
        ]);
      } finally {
        stop?.();
      }
    },
    cleanupError: () => entry.cleanupError,
    release: () => {
      clearTimeout(timer);
      if (exited(child)) live.delete(entry);
    },
  };
}

/** A rooted command's end and bounded cleanup outcome. */
export interface SettledTree {
  end: Ended;
  rootGone: boolean;
  cleanupError: string | undefined;
  timedOut: boolean;
}

/**
 * Wait for a rooted command to finish, end its tree, and wait for bounded
 * cleanup and root exit. Pass the returned promise to `readWithin`,
 * `readBounded`, or `drain` started at spawn so reading avoids backpressure
 * while the drain grace begins only after bounded cleanup has had its chance
 * to close the pipes.
 */
export function settleRooted<
  Out extends "pipe" | "inherit",
  Err extends "pipe" | "inherit",
>(
  tree: Rooted<Out, Err>,
  signal: NodeJS.Signals = "SIGKILL",
): Promise<SettledTree> {
  return tree.ended.then(async (end) => {
    const timedOut = tree.timedOut();
    tree.end(signal);
    const rootGone = await tree.rootExited();
    const cleanupError = tree.cleanupError();
    return { end, rootGone, cleanupError, timedOut };
  });
}

/** How long a stream is still read once the command it belongs to has ended. */
export const DRAIN_GRACE_MS = 2_000;

/**
 * Pass `stream`'s chunks to `onChunk` until it ends, but no longer than
 * `DRAIN_GRACE_MS` after `ended`: a descendant that detached itself is
 * outside the tree's group, can inherit the pipe, and can keep it open after
 * the command it belongs to has ended, so a read that waited for it would
 * never complete. Time in which the caller blocked this thread is not counted
 * (`afterGrace`). When the grace has passed, the read end is closed, so a
 * descendant that still holds the write end no longer keeps this process.
 *
 * The answer is whether the stream was read to its end: `false` when the
 * grace closed it or it errored, so a caller never reads a cut-off stream as
 * a complete one.
 */
export async function readWithin(
  stream: ReadableStream<Uint8Array>,
  ended: Promise<unknown>,
  onChunk: (chunk: Uint8Array) => void,
): Promise<boolean> {
  const reader = stream.getReader();
  const drained = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      onChunk(value);
    }
  })();
  // The command may end after the stream errors: the rejection is kept for
  // the race below rather than reported as unhandled.
  void drained.catch(() => undefined);
  let stop: (() => void) | undefined;
  let expired = false;
  try {
    await ended;
    return await Promise.race([
      // A stream that errored lost whatever came after the error.
      drained.then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((settle) => {
        stop = afterGrace(DRAIN_GRACE_MS, () => {
          expired = true;
          settle(false);
        });
      }),
    ]);
  } finally {
    stop?.();
    // Closing the read end lets this process settle while a descendant
    // still holds the write end.
    if (expired) await reader.cancel().catch(() => undefined);
  }
}

/** `stream`'s text, and whether it was read to its end. */
export async function readBounded(
  stream: ReadableStream<Uint8Array>,
  ended: Promise<unknown>,
): Promise<{ text: string; complete: boolean }> {
  const decoder = new TextDecoder();
  let text = "";
  const complete = await readWithin(stream, ended, (chunk) => {
    text += decoder.decode(chunk, { stream: true });
  });
  return { text: text + decoder.decode(), complete };
}

/** A command line this script cannot run. */
class UsageError extends Error {}

/** Run the command, report its code, and stay the tree's root until it is ended. */
async function main(argv: string[]): Promise<number> {
  if (argv.length === 0) throw new UsageError("a command is required");
  let code: number;
  let startError: StartError | undefined;
  let signalCode: string | undefined;
  try {
    const child = Bun.spawn(argv, { stdio: ["ignore", "inherit", "inherit"] });
    code = await child.exited;
    if (child.signalCode !== null) signalCode = String(child.signalCode);
  } catch (error) {
    // Without a caller to report to, this process is the command: it ends with it.
    if (!process.send) throw error;
    startError = {
      code: (error as NodeJS.ErrnoException | undefined)?.code,
      message: error instanceof Error ? error.message : String(error),
    };
    code = 127;
  }
  if (!process.send) return code;
  process.send(startError ? { startError } : { exitCode: code, signalCode });
  // Stay alive as the tree's root until the caller ends the tree, or leaves.
  const alive = setInterval(() => undefined, 60_000);
  process.on("disconnect", () => clearInterval(alive));
  return code;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
