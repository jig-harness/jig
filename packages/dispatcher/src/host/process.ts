// Scope: the programs the loop starts: git and gh, run to their end, and the
// harness, named so that a later process can tell whether it still runs.
import { execFile } from "node:child_process";
import { Database, SQLiteError } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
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

/** A tool gave no answer. It may the next time. */
export class ToolFailed extends ProgramFailed {
  readonly exit:
    | { code: number | string | null | undefined; stderr: string }
    | undefined;
  constructor(message: string, exit?: ToolFailed["exit"]) {
    super(message);
    this.exit = exit;
  }
}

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

/** Set by the unit, whose control group then holds this host's work alone. */
export const IN_UNIT = "JIG_DISPATCHER_UNIT";
export const isInUnit = () => process.env[IN_UNIT] !== undefined;
const GROUPS = "/sys/fs/cgroup";
const LEAVING_MS = 5_000;
const KILLED_MS = 5_000;

/** The harness of one attempt with all it starts, apart from the others. */
export interface Group {
  /** The command that runs `program` in this group from its first moment. */
  readonly within: (program: string, args: readonly string[]) => string[];
  /** Make sure that nothing is left in it, by force if it must be. */
  readonly clear: (clock: HostClock) => Promise<void>;
}

/** A control group below the unit's own, or undefined outside a unit. The
 * harness cannot find a process that left its group and emptied its
 * environment, but that process cannot leave this one. */
export function openGroup(name: string): Group | undefined {
  if (!isInUnit()) return undefined;
  const own = /^0::(\/.+)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"));
  if (!own) throw new ProgramFailed("This host has no control groups v2");
  const at = join(GROUPS, own[1] ?? "", name);
  try {
    mkdirSync(at, { recursive: true });
  } catch (error) {
    throw new ProgramFailed(
      `The unit gives this process no control group of its own: ${error}`,
    );
  }
  const isEmpty = () =>
    /^populated 0$/m.test(readFileSync(join(at, "cgroup.events"), "utf8"));
  async function emptyWithin(ms: number, clock: HostClock) {
    for (let left = ms; left > 0 && !isEmpty(); left -= 100)
      await clock.sleep(100);
    return isEmpty();
  }
  return {
    // The shell becomes the program, so the process keeps its name.
    within: (program, args) => [
      "/bin/sh",
      "-c",
      'echo $$ > "$0" && exec "$@"',
      join(at, "cgroup.procs"),
      program,
      ...args,
    ],
    async clear(clock) {
      if (!existsSync(at)) return;
      if (!(await emptyWithin(LEAVING_MS, clock))) {
        writeFileSync(join(at, "cgroup.kill"), "1");
        if (!(await emptyWithin(KILLED_MS, clock)))
          throw new StillRunning("A process of the attempt cannot be killed");
      }
      rmdirSync(at);
    },
  };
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
    env,
    cwd,
  }: {
    signal: AbortSignal;
    timeoutMs: number;
    maxBytes?: number;
    cwd?: string;
    env?: Readonly<Record<string, string>>;
  },
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(
    program,
    args,
    {
      cwd,
      signal,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: maxBytes,
      env: {
        ...process.env,
        ...env,
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
      },
    },
    (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const note = stderr.trim().slice(-400);
      reject(
        new ToolFailed(
          `${program.split("/").at(-1)} failed: ${note || error.message}`,
          { code: error.code, stderr: note },
        ),
      );
    },
  );
  return promise;
}
