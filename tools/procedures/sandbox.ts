/**
 * The confinement's one description: the two commands that start a check, as
 * arguments and nothing else. Every check and every probe is started with
 * what these functions return, so what a probe finds closed is closed for a
 * check.
 *
 * `scopeCommand` puts the process in a control group of its own, which bounds
 * its memory, processor and processes and ends them all at once.
 * `sandboxArguments` gives it namespaces of its own with nothing of the host
 * in them: an empty read-only root that holds the runtime and the staged
 * files, one writable directory of a bounded size, no network, no capability,
 * no environment, and the system call filter.
 */

const MIB = 1024 * 1024;

/** What one check may use. Every value is a positive whole number. */
export interface ConfinementLimits {
  /** Memory, the scratch directory included. Nothing is swapped. */
  memoryBytes: number;
  /** Processes and threads together. */
  processes: number;
  /** Processor time, as a share of one processor. */
  cpuPercent: number;
  /** The one writable directory. */
  scratchBytes: number;
  /** Standard output: more stops the check. */
  outputBytes: number;
  /** Standard error: more is dropped. */
  diagnosticBytes: number;
}

export const DEFAULT_LIMITS: ConfinementLimits = {
  memoryBytes: 512 * MIB,
  processes: 64,
  cpuPercent: 100,
  scratchBytes: 64 * MIB,
  outputBytes: 64 * 1024,
  diagnosticBytes: 16 * 1024,
};

/** Changes whenever what a verified host promises changes, so an earlier verification no longer counts. */
export const PROFILE_VERSION = 2;

/** Where a check finds its parts. */
export const RUNTIME = "/runtime/bun";
export const PROCEDURE = "/procedure";
export const INPUTS = "/case";
export const SCRATCH = "/scratch";

/** The most files one process of a check may hold open. Pipes count towards a bound the host's user shares, so few are allowed. */
const MOST_FILES = 1024;

/** The host's name as a check reads it. */
const HOST_NAME = "confined-check";

/**
 * The descriptors a launch hands to bubblewrap beside the three standard
 * ones: its arguments, the system call filter, the gate it waits at until the
 * host has read the limits back, and the file it reports the check's exit in.
 * It closes each of them before the check starts.
 */
export const DESCRIPTORS = { arguments: 3, filter: 4, gate: 5, status: 6 };

/** A staged file or directory and where the check sees it, always read-only. */
export interface ReadOnlyMount {
  source: string;
  target: string;
}

/**
 * The check's whole environment. The runtime sizes its heap from the machine's
 * memory, so it is told the bound it lives under instead.
 */
const environment = (limits: ConfinementLimits): [string, string][] => [
  ["HOME", SCRATCH],
  ["TMPDIR", SCRATCH],
  ["TZ", "UTC"],
  ["NO_COLOR", "1"],
  ["DO_NOT_TRACK", "1"],
  ["BUN_JSC_forceRAMSize", String(limits.memoryBytes)],
  ["BUN_RUNTIME_TRANSPILER_CACHE_PATH", "0"],
];

const readOnly = (mounts: readonly ReadOnlyMount[]) =>
  mounts.flatMap(({ source, target }) => ["--ro-bind", source, target]);

/**
 * bubblewrap's arguments, which it reads from a descriptor: on its command
 * line the check could read them, staged paths included.
 */
export function sandboxArguments(plan: {
  limits: ConfinementLimits;
  /** The runtime with its loader and libraries, `/procedure` and `/case`. */
  mounts: readonly ReadOnlyMount[];
  /** Empty files and directories laid over what `/proc` says of the host. */
  masks: readonly ReadOnlyMount[];
}): string[] {
  return [
    // Every namespace, required: `--unshare-all` alone goes on without a user
    // or a control group namespace where the host refuses one.
    "--unshare-all",
    "--unshare-user",
    "--unshare-cgroup",
    "--disable-userns",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    ...["--cap-drop", "ALL"],
    ...["--hostname", HOST_NAME],
    ...["--seccomp", String(DESCRIPTORS.filter)],
    ...["--block-fd", String(DESCRIPTORS.gate)],
    ...["--json-status-fd", String(DESCRIPTORS.status)],
    ...["--size", String(MIB), "--tmpfs", "/"],
    ...readOnly(plan.mounts),
    ...["--proc", "/proc"],
    ...readOnly(plan.masks),
    ...["--dev", "/dev", "--remount-ro", "/dev"],
    ...["--size", String(plan.limits.scratchBytes), "--tmpfs", SCRATCH],
    ...environment(plan.limits).flatMap((pair) => ["--setenv", ...pair]),
    ...["--chdir", SCRATCH],
    // Last, when every mount point exists.
    ...["--remount-ro", "/"],
  ];
}

/** The host programs a launch runs, by absolute path. */
export interface HostPrograms {
  systemdRun: string;
  systemctl: string;
  bubblewrap: string;
  env: string;
  prlimit: string;
}

/** The control group's bounds, and how it ends when this process is no longer there to end it. */
function scopeProperties(
  limits: ConfinementLimits,
  lifetimeMs: number,
): string[] {
  return [
    `MemoryMax=${limits.memoryBytes}`,
    "MemorySwapMax=0",
    // Past its memory the whole check ends, never a part of it that the rest
    // could go on without.
    "OOMPolicy=kill",
    `TasksMax=${limits.processes}`,
    `CPUQuota=${limits.cpuPercent}%`,
    `RuntimeMaxSec=${Math.ceil(lifetimeMs)}ms`,
    // A check may ignore a polite signal, so the first one is the last.
    "KillSignal=SIGKILL",
    "SendSIGKILL=yes",
    "TimeoutStopSec=1s",
  ];
}

/**
 * The command that starts `program`, a path under `/procedure`, in the scope
 * `unit`. `env -i` empties the environment before bubblewrap starts: it stays
 * the sandbox's first process, whose environment the check can read. Nothing
 * here names the host, since the check reads this command line too.
 *
 * `prlimit` bounds a core dump at one byte. Where the host hands a crashed
 * program's memory to a program of its own, that one runs outside every
 * sandbox, and only this exact limit keeps the kernel from starting it: it
 * ignores any other, zero included.
 */
export function scopeCommand(launch: {
  programs: HostPrograms;
  unit: string;
  limits: ConfinementLimits;
  /** When the service manager ends the scope by itself. */
  lifetimeMs: number;
  program: string;
}): string[] {
  return [
    launch.programs.systemdRun,
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    `--unit=${launch.unit}`,
    ...scopeProperties(launch.limits, launch.lifetimeMs).flatMap((property) => [
      "--property",
      property,
    ]),
    "--",
    launch.programs.prlimit,
    "--core=1:1",
    `--nofile=${MOST_FILES}:${MOST_FILES}`,
    launch.programs.env,
    "-i",
    launch.programs.bubblewrap,
    ...["--args", String(DESCRIPTORS.arguments)],
    "--",
    RUNTIME,
    "--no-env-file",
    "--no-install",
    `${PROCEDURE}/${launch.program}`,
  ];
}
