// Scope: the programs the loop starts: git and gh, run to their end, and the
// harness, named so that a later process can tell whether it still runs.
import { execFile } from "node:child_process";
import { Database, SQLiteError } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostClock } from "@jig/protocol/hub-client";

const OUTPUT_LIMIT = 4 << 20;

/** A process id alone names no process: the system uses it again. */
export interface ProcessName {
  readonly pid: number;
  /** The boot, and the process's start in clock ticks since. */
  readonly start: string;
}

/** Something that had to be gone still runs, or may. */
export class StillRunning extends Error {}

export class ProgramFailed extends Error {}

function startOf(pid: number): string | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw error;
  }
  // The command's name, in parentheses, may hold anything. After it come the
  // state and, as the 20th field, the start.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [status] = fields;
  if (status === "Z" || status === "X") return undefined;
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return `${boot}:${fields[19]}`;
}

export function nameProcess(pid: number): ProcessName | undefined {
  const start = startOf(pid);
  return start === undefined ? undefined : { pid, start };
}

const runs = ({ pid, start }: ProcessName) => startOf(pid) === start;

/** Set by the unit, whose process list then holds this host's work alone. */
export const IN_UNIT = "JIG_DISPATCHER_UNIT";
export const isInUnit = () => process.env[IN_UNIT] !== undefined;
const LEAVING_MS = 5_000;

/** Make sure that nothing else is left in the unit. The harness cannot find a
 * process that left its group and emptied its environment, but it cannot leave
 * the unit. Outside one nobody can tell, so `run` starts only in its unit. */
export async function aloneInUnit(clock: HostClock): Promise<void> {
  if (!isInUnit()) return;
  const [, group = ""] = readFileSync("/proc/self/cgroup", "utf8")
    .trim()
    .split("::");
  const others = () =>
    readFileSync(join("/sys/fs/cgroup", group, "cgroup.procs"), "utf8")
      .split("\n")
      .filter((pid) => pid !== "" && Number(pid) !== process.pid);
  for (let left = LEAVING_MS; others().length > 0; left -= 100) {
    if (left <= 0)
      throw new StillRunning("The worker left a process behind in the unit");
    await clock.sleep(100);
  }
}

/** Keep a second dispatcher off this host's files until this is disposed. The
 * file stays empty: what counts is its lock, which ends with the process. */
export function holdAlone(path: string): Disposable {
  const lock = new Database(path, { create: true });
  try {
    lock.run("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY")
      throw new StillRunning("The dispatcher of this hub already runs");
    throw error;
  }
  return { [Symbol.dispose]: () => lock.close() };
}

async function isGone(name: ProcessName, withinMs: number, clock: HostClock) {
  const steps = Math.ceil(withinMs / 100);
  for (let step = 0; step < steps && runs(name); step += 1)
    await clock.sleep(100);
  return !runs(name);
}

/** End the harness an earlier process of this host left behind. */
export async function endLeftover(
  name: ProcessName,
  graceMs: number,
  clock: HostClock,
): Promise<void> {
  if (!runs(name)) return;
  process.kill(name.pid, "SIGTERM");
  if (await isGone(name, graceMs, clock)) return;
  process.kill(name.pid, "SIGKILL");
  // A killed harness cannot say that its agent ended. Its guard ends that
  // agent, or else its next start does before it takes an order.
  throw new StillRunning(
    "An earlier harness had to be killed, so its agent may still run",
  );
}

/** Run a program to its end and return what it printed. */
export function runTool(
  program: string,
  args: readonly string[],
  {
    signal,
    timeoutMs,
    maxBytes = OUTPUT_LIMIT,
  }: { signal: AbortSignal; timeoutMs: number; maxBytes?: number },
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(
    program,
    args,
    {
      signal,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: maxBytes,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
      },
    },
    (error, stdout, stderr) => {
      if (error)
        reject(
          new ProgramFailed(
            `${program.split("/").at(-1)} failed: ${stderr.trim().slice(-400) || error.message}`,
          ),
        );
      else resolve(stdout);
    },
  );
  return promise;
}
