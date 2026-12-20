/**
 * A run held to a deadline from outside: the scheduler bounds nothing, so the
 * process it starts runs the collection as a child that leads its own process
 * group. Past the deadline, or when this process is told to stop, the group
 * gets `SIGTERM`, then `SIGKILL` once `graceMs` has passed, long enough for a
 * removal in hand to finish and its locks to be released.
 */
import { spawn } from "node:child_process";
import { log } from "../../../../plugin/shared/log.ts";

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const POLL_MS = 50;

export interface Supervision {
  deadlineMs: number;
  graceMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Signals the group `pid` leads; false once no process is left in it. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    // EPERM: a member exists that this process may not signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ends the group `pid` leads: `SIGTERM`, then `SIGKILL` for what outlives `graceMs`. */
async function endGroup(pid: number, graceMs: number): Promise<void> {
  const until = performance.now() + graceMs;
  let alive = signalGroup(pid, "SIGTERM");
  while (alive && performance.now() < until) {
    await Bun.sleep(POLL_MS);
    alive = signalGroup(pid, 0);
  }
  if (alive) signalGroup(pid, "SIGKILL");
}

/**
 * Runs `command` to its exit status. A run that was stopped did not finish, so
 * it fails whatever status it exits with.
 */
export async function superviseRun(
  command: readonly string[],
  { deadlineMs, graceMs = 30_000, env = process.env }: Supervision,
): Promise<number> {
  const [program = "", ...args] = command;
  const child = spawn(program, args, {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
    env,
  });
  const exited = new Promise<number>((resolve) => {
    child.on("error", (error) => {
      log.error(`jig gc: the run did not start: ${error.message}`);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
  let ending: Promise<void> | undefined;
  const stop = (why: string): void => {
    if (ending !== undefined || child.pid === undefined) return;
    log.error(`jig gc: ${why}; the run was stopped`);
    ending = endGroup(child.pid, graceMs);
  };
  const onSignal = (signal: NodeJS.Signals): void => stop(`got ${signal}`);
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  const deadline = setTimeout(
    () => stop(`ran past ${Math.ceil(deadlineMs / 1000)}s`),
    deadlineMs,
  );
  try {
    const code = await exited;
    await ending;
    return ending === undefined ? code : code || 1;
  } finally {
    clearTimeout(deadline);
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  }
}
