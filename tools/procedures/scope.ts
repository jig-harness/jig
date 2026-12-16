/**
 * A check's control group, read and ended through the kernel's own files. The
 * service manager is asked for limits, and this reads back the ones the
 * kernel holds, so a limit it ignored is found before a check starts. Ending
 * the group kills every process in it at once, whatever it started and
 * however it detached, and counts as done only when the kernel says the group
 * is empty or gone.
 */
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { errnoCode, swallow } from "../../plugin/shared/errors.ts";
import type { ConfinementLimits } from "./sandbox.ts";

const CGROUPS = "/sys/fs/cgroup";

/** How long to wait between two looks at a group that should be ending. */
const POLL_MS = 2;

/** The kernel holds memory in whole pages, so it may round a bound down by less than its largest page. */
const LARGEST_PAGE = 65_536;

/** Whether this host keeps every process in the one hierarchy a scope's limits are read from. */
export const hasUnifiedGroups = (): boolean =>
  existsSync(join(CGROUPS, "cgroup.controllers"));

/**
 * The control group a process is in, from its `/proc/<pid>/cgroup`, when it is
 * the scope `unit`'s; `null` while the process is elsewhere.
 */
export function scopeIn(listing: string, unit: string): string | null {
  // The unified hierarchy's line: number 0, no controllers, then the path.
  const unified = listing
    .split("\n")
    .map((line) => line.split(":"))
    .filter(
      ([hierarchy, controllers]) => hierarchy === "0" && controllers === "",
    )
    .map(([, , ...path]) => path.join(":"))
    .find((path) => path.startsWith("/"));
  return unified?.endsWith(`/${unit}`) ? join(CGROUPS, unified) : null;
}

/** Whether `text`, as the kernel wrote it, holds the bound asked for. */
type Holds = (text: string) => boolean;

function bounds(
  limits: ConfinementLimits,
): readonly (readonly [file: string, controller: string, Holds])[] {
  const share = (text: string): number => {
    const [quota, period] = text.split(" ").map(Number);
    return (quota ?? Number.NaN) / (period ?? Number.NaN);
  };
  return [
    [
      "memory.max",
      "memory",
      (text) => {
        const below = limits.memoryBytes - Number(text);
        return text !== "" && below >= 0 && below < LARGEST_PAGE;
      },
    ],
    ["memory.swap.max", "memory", (text) => text === "0"],
    ["memory.oom.group", "memory", (text) => text === "1"],
    ["pids.max", "pids", (text) => text === String(limits.processes)],
    ["cpu.max", "cpu", (text) => share(text) === limits.cpuPercent / 100],
  ];
}

/** The first limit the kernel does not hold for the group as asked, in words; `null` when it holds them all. */
export function limitGap(
  directory: string,
  limits: ConfinementLimits,
): string | null {
  for (const [file, controller, holds] of bounds(limits)) {
    let text: string;
    try {
      text = readFileSync(join(directory, file), "utf8").trim();
    } catch (error) {
      return `the kernel shows no ${file} for the check's control group (${errnoCode(error) ?? "unreadable"}), so the ${controller} controller is not delegated to the user's service manager`;
    }
    if (!holds(text))
      return `the kernel holds ${file} at ${JSON.stringify(text)}, not at the limit asked for`;
  }
  return null;
}

/** Whether a process may be left in the group. A state that cannot be read counts as one. */
export function occupied(directory: string): boolean {
  try {
    const events = readFileSync(join(directory, "cgroup.events"), "utf8");
    return !/^populated 0$/m.test(events);
  } catch (error) {
    swallow(error, "a group that is gone has no state to read");
    return existsSync(directory);
  }
}

/** Have the kernel kill every process in the group at once; `false` where the group is gone or the kernel has no such file. */
function killGroup(directory: string): boolean {
  try {
    // The file may be written and not read, and is never made here.
    const kill = openSync(join(directory, "cgroup.kill"), constants.O_WRONLY);
    try {
      writeSync(kill, "1");
    } finally {
      closeSync(kill);
    }
    return true;
  } catch (error) {
    swallow(error, "the service manager is asked instead, if a group is left");
    return false;
  }
}

/**
 * End every process in the group and wait until the kernel reports none left;
 * `false` when it did not within the deadline. A kernel without
 * `cgroup.kill` is asked through `killUnit`, the service manager's own kill.
 */
export async function endScope(
  directory: string,
  options: {
    deadlineMs: number;
    killUnit?: () => void;
    /** Called before each wait. */
    onWait?: () => void;
  },
): Promise<boolean> {
  const deadline = performance.now() + options.deadlineMs;
  if (!occupied(directory)) return true;
  if (!killGroup(directory) && existsSync(directory)) options.killUnit?.();
  while (occupied(directory)) {
    if (performance.now() > deadline) return false;
    options.onWait?.();
    await Bun.sleep(POLL_MS);
  }
  return true;
}
