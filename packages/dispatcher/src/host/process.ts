// Scope: the programs the loop starts: git and gh, run to their end, and the
// harness, named so that a later process can tell whether it still runs.
import { execFile } from "node:child_process";
import { Database, SQLiteError } from "bun:sqlite";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { HostClock } from "@jig/protocol/hub-client";
import { DISPATCHER_SUBGROUP } from "../effects/runtime.ts";
import type { GhArgs } from "../gh-calls.ts";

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
    | {
        code: number | string | null | undefined;
        stderr: string;
        stdout?: string;
      }
    | undefined;
  constructor(message: string, exit?: ToolFailed["exit"]) {
    super(message);
    this.exit = exit;
  }
}

/** A tool ended well, but what it printed is damaged or not whole. That says
 * nothing of what it was asked about. */
export class AnswerUnreadable extends ToolFailed {}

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

/** What one agent with all it starts may use. */
export interface AgentLimits {
  readonly memoryMiB?: number;
  /** Processes and threads. */
  readonly tasks?: number;
  /** One core is 100 ms of CPU time in each 100 ms period. */
  readonly cpuCores?: number;
}

const DISPATCHER_CPU_WEIGHT = 1_000;
const ATTEMPT_CPU_WEIGHT = 10;
const CPU_PERIOD_US = 100_000;

type Cpu = { readonly quota: string | undefined };

type Placement = {
  readonly root: string;
  cpu?: Cpu;
  agentLimits?: AgentLimits;
};

/** Set once the dispatcher has moved out of the unit's group. */
let placement: Placement | undefined;

function ownGroup(): string {
  const own = /^0::(\/.+)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"));
  if (!own?.[1]) throw new ProgramFailed("This host has no control groups v2");
  return join(GROUPS, own[1]);
}

/** The group below which this process opens others. */
export const unitGroup = (): string => placement?.root ?? ownGroup();

/** The command that runs `program` in `group` from its first moment. The shell
 * becomes the program, so the process keeps its name. */
export const startIn = (
  group: string,
  program: string,
  args: readonly string[],
): string[] => [
  "/bin/sh",
  "-c",
  'echo $$ > "$0" && exec "$@"',
  join(group, "cgroup.procs"),
  program,
  ...args,
];

const agentControllers = ({ memoryMiB, tasks }: AgentLimits) =>
  [
    ...(memoryMiB === undefined ? [] : ["+memory"]),
    ...(tasks === undefined ? [] : ["+pids"]),
  ].join(" ");

function setCpu(at: string, { quota }: Cpu) {
  writeFileSync(join(at, "cpu.weight"), String(ATTEMPT_CPU_WEIGHT));
  if (quota !== undefined) writeFileSync(join(at, "cpu.max"), quota);
}

function enableCpu(root: string, cores: number | undefined): Cpu {
  const control = join(root, "cgroup.subtree_control");
  const cpu = {
    quota:
      cores === undefined
        ? undefined
        : `${Math.round(cores * CPU_PERIOD_US)} ${CPU_PERIOD_US}`,
  };
  writeFileSync(control, "+cpu");
  try {
    const probe = join(root, "check-cpu");
    mkdirSync(probe);
    try {
      setCpu(probe, cpu);
      writeFileSync(
        join(root, DISPATCHER_SUBGROUP, "cpu.weight"),
        String(DISPATCHER_CPU_WEIGHT),
      );
    } finally {
      rmdirSync(probe);
    }
  } catch (error) {
    writeFileSync(control, "-cpu");
    throw error;
  }
  return cpu;
}

/** The unit's group can pass controllers on only while it holds no process.
 * Move the dispatcher before it starts anything and try the limits before
 * claiming work. CPU is independent of the optional memory and task limits. */
export function limitAgents(
  limits: AgentLimits | undefined,
  log: (event: string, details: object) => void,
): void {
  if (!isInUnit()) return;
  let root: string;
  try {
    root = ownGroup();
    const leaf = join(root, DISPATCHER_SUBGROUP);
    mkdirSync(leaf, { recursive: true });
    writeFileSync(join(leaf, "cgroup.procs"), String(process.pid));
  } catch (error) {
    log("agent-limits-unavailable", { reason: String(error) });
    return;
  }
  placement = { root };
  const unavailable: string[] = [];
  const { cpuCores, ...agentLimits } = limits ?? {};
  try {
    placement.cpu = enableCpu(root, cpuCores);
  } catch (error) {
    unavailable.push(`cpu: ${error}`);
  }
  try {
    const controllers = agentControllers(agentLimits);
    if (controllers) {
      writeFileSync(join(root, "cgroup.subtree_control"), controllers);
      placement.agentLimits = agentLimits;
      openGroup("check-agent")?.discard();
    }
  } catch (error) {
    delete placement.agentLimits;
    unavailable.push(`memory or tasks: ${error}`);
  }
  if (unavailable.length > 0)
    log("agent-limits-unavailable", { reason: unavailable.join(", ") });
  if (placement.cpu || placement.agentLimits)
    log("agent-limits", {
      ...placement.agentLimits,
      ...(placement.cpu && {
        cpuWeight: ATTEMPT_CPU_WEIGHT,
        cpuCores,
      }),
    });
}

/** At the memory limit the kernel ends one process, most often the largest. */
function setLimits(at: string, { memoryMiB, tasks }: AgentLimits): void {
  if (memoryMiB !== undefined) {
    writeFileSync(join(at, "memory.max"), String(memoryMiB * 1024 * 1024));
    writeFileSync(join(at, "memory.swap.max"), "0");
  }
  if (tasks !== undefined) writeFileSync(join(at, "pids.max"), String(tasks));
}

function prepareAgent(
  at: string,
  harness: string,
  agent: string,
  limits: AgentLimits,
) {
  const { memoryMiB, tasks } = limits;
  // An older harness leaves its agent beside itself: this holds both.
  setLimits(at, {
    ...(memoryMiB === undefined ? {} : { memoryMiB: memoryMiB + 512 }),
    ...(tasks === undefined ? {} : { tasks: tasks + 64 }),
  });
  writeFileSync(join(at, "cgroup.subtree_control"), agentControllers(limits));
  mkdirSync(harness, { recursive: true });
  mkdirSync(agent, { recursive: true });
  setLimits(agent, limits);
}

/** The harness of one attempt with all it starts, apart from the others. */
export interface Group {
  /** Where the harness puts its agent, when agents have limits. */
  readonly agentPath?: string;
  /** The limit this attempt met, if any. */
  readonly limitMet: () => "memory" | "tasks" | undefined;
  /** The command that runs `program` in this group from its first moment. */
  readonly within: (program: string, args: readonly string[]) => string[];
  /** Remove it while nothing runs in it. */
  readonly discard: () => void;
  /** Make sure that nothing is left in it, by force if it must be. */
  readonly clear: (clock: HostClock) => Promise<void>;
}

/** A control group below the unit's own, or undefined outside a unit. The
 * harness cannot find a process that left its group and emptied its
 * environment, but that process cannot leave this one. */
export function openGroup(name: string): Group | undefined {
  if (!isInUnit()) return undefined;
  const at = join(unitGroup(), name);
  const { agentLimits, cpu } = placement ?? {};
  // With memory or task limits the harness stays beside its agent, so that
  // it can end it. CPU applies to the whole attempt, including old harnesses.
  const harness = agentLimits ? join(at, "harness") : at;
  const agent = agentLimits && join(at, "agent");
  const discard = () => {
    for (const group of [agent, harness, at])
      if (group && existsSync(group)) rmdirSync(group);
  };
  let created: string | undefined;
  try {
    created = mkdirSync(at, { recursive: true });
    if (cpu) setCpu(at, cpu);
    if (agentLimits && agent) prepareAgent(at, harness, agent, agentLimits);
  } catch (error) {
    if (created) discard();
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
  const counted = (group: string, file: string, line: RegExp) =>
    existsSync(join(group, file)) &&
    line.test(readFileSync(join(group, file), "utf8"));
  return {
    ...(agent ? { agentPath: agent } : {}),
    discard,
    limitMet() {
      if (!agent || !existsSync(at)) return undefined;
      const groups = [agent, at];
      // Reaching the limit is ordinary, as cache then makes room. An `oom` is not.
      if (groups.some((g) => counted(g, "memory.events.local", /^oom [1-9]/m)))
        return "memory";
      if (groups.some((g) => counted(g, "pids.events", /^max [1-9]/m)))
        return "tasks";
      return undefined;
    },
    within: (program, args) => startIn(harness, program, args),
    async clear(clock) {
      if (!existsSync(at)) return;
      if (!(await emptyWithin(LEAVING_MS, clock))) {
        writeFileSync(join(at, "cgroup.kill"), "1");
        if (!(await emptyWithin(KILLED_MS, clock)))
          throw new StillRunning("A process of the attempt cannot be killed");
      }
      discard();
    },
  };
}

/** Keep a second dispatcher off this host's files until this is disposed. The
 * file stays empty: what counts is its lock, which ends with the process. */
export function holdAlone(path: string): Disposable {
  // Made here, because SQLite would make it readable to others.
  const { O_RDWR, O_CREAT, O_NOFOLLOW = 0 } = constants;
  closeSync(openSync(path, O_RDWR | O_CREAT | O_NOFOLLOW, 0o600));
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
/** Run the host's `gh` with a vector `ghCall` built from gh-calls.ts. It is
 * the only way the host runs `gh`, so a credential wrapper that admits that
 * table admits every call. */
export const runGh = (
  gh: string,
  args: GhArgs,
  options: Parameters<typeof runTool>[2],
): Promise<string> => runTool(gh, args, options);

export function runTool(
  program: string,
  args: readonly string[],
  {
    signal,
    timeoutMs,
    maxBytes = OUTPUT_LIMIT,
    env,
    cwd,
    input,
  }: {
    signal: AbortSignal;
    timeoutMs: number;
    maxBytes?: number;
    cwd?: string;
    env?: Readonly<Record<string, string>>;
    input?: string | undefined;
  },
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = execFile(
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
          { code: error.code, stderr: note, stdout },
        ),
      );
    },
  );
  if (input !== undefined && child.stdin) {
    child.stdin.on("error", reject);
    child.stdin.end(input);
  }
  return promise;
}
