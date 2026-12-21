// Scope: how many agents this host's memory holds, as the operator sized one
// agent and what must stay free. The host reads its free memory and what is
// left of its service's own limit before each claim. A shortage lowers the
// count at once; room raises it only after it lasted a few minutes. Running
// agents are never ended for it: it only keeps new ones from starting.
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { HostClock } from "@jig/protocol/hub-client";

export interface MemorySettings {
  /** What one agent needs, in MiB. */
  readonly perAgentMiB: number;
  /** What stays free beside the agents, in MiB. */
  readonly keepFreeMiB: number;
}

/** In bytes. A figure that cannot be read is left out. */
export interface MemoryReading {
  /** The machine's available memory. */
  readonly freeBytes?: number;
  /** What is left of the service's own limit, or null when it has none. */
  readonly leftBytes?: number | null;
}

const MIB = 1024 * 1024;
const DEFAULT_AGENT_MIB = 8192;
const AGENT_TASKS_MAX = 512;

export interface AgentLimits {
  readonly memoryBytes: number;
  readonly tasks: number;
}

/** Give the hard ceiling a quarter more room than the admission estimate. */
export function agentLimits(memory?: MemorySettings): AgentLimits {
  return {
    memoryBytes:
      (memory ? Math.ceil(memory.perAgentMiB * 1.25) : DEFAULT_AGENT_MIB) * MIB,
    tasks: AGENT_TASKS_MAX,
  };
}

/** A new agent may not use its memory yet. Until then the host holds it back. */
export const WARM_MS = 120_000;
/** How long room must last before the host takes more. */
export const RAISE_MS = 180_000;

/** A missing file gives null, one that may not be read nothing. */
const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    return error.code === "ENOENT" ? null : undefined;
  }
};

/** A `name value` line of `/proc/meminfo` or `memory.stat`. */
function field(
  text: string | null | undefined,
  name: string,
): number | undefined {
  const found = text?.match(new RegExp(`^${name}:?\\s+(\\d+)`, "m"));
  return found ? Number(found[1]) : undefined;
}

/** What is left below one cgroup's limit, null without one (also when the
 * memory controller gives it no file). Cache it could drop counts as free, as
 * the kernel reclaims it first. */
function leftBelow(group: string): number | null | undefined {
  const text = readText(join(group, "memory.max"));
  if (text === undefined) return undefined;
  const max = text?.trim();
  if (max === undefined || max === "max") return null;
  const current = readText(join(group, "memory.current"))?.trim();
  if (!/^\d+$/.test(max) || !current || !/^\d+$/.test(current))
    return undefined;
  const cache = field(readText(join(group, "memory.stat")), "inactive_file");
  return Math.max(0, Number(max) - Math.max(0, Number(current) - (cache ?? 0)));
}

/** The least left below the limits of this process's own cgroup (version 2)
 * and of each group above it, as a slice or a container may set the lower
 * one; null without any. */
function leftInGroup(root: string): number | null | undefined {
  const groups = readText(join(root, "proc/self/cgroup"));
  if (groups === undefined) return undefined;
  const own = groups?.match(/^0::(\/.*)$/m);
  if (!own) return null;
  let least: number | null = null;
  for (let path = own[1] ?? "/"; ; path = posix.dirname(path)) {
    const left = leftBelow(join(root, "sys/fs/cgroup", path));
    if (left === undefined) return undefined;
    if (left !== null) least = Math.min(least ?? left, left);
    if (path === "/" || path === ".") return least;
  }
}

/** Read the machine's memory under `root`, which only a test changes. */
export function readMemory(root = "/"): MemoryReading {
  const free = field(readText(join(root, "proc/meminfo")), "MemAvailable");
  const leftBytes = leftInGroup(root);
  return {
    ...(free === undefined ? {} : { freeBytes: free * 1024 }),
    ...(leftBytes === undefined ? {} : { leftBytes }),
  };
}

export function memoryRoom(
  { perAgentMiB, keepFreeMiB }: MemorySettings,
  read: () => MemoryReading,
  clock: Pick<HostClock, "now">,
  log: (event: string, details?: object) => void,
  /** The number changed, so the Hub should hear it. */
  changed: () => void,
) {
  /** The share of each agent whose memory is held back: from its seat until
   * it has run for a while. */
  const shares = new Set<{ launchedAtMs?: number }>();
  /** How many agents memory holds, those running too. None before a first
   * reading: then memory limits nothing. */
  let agents: number | undefined;
  let rising: { readonly sinceMs: number; lowest: number } | undefined;
  let isUnread = false;

  /** What the reading holds now, or nothing when a figure cannot be read. */
  function current(running: number): number | undefined {
    const { freeBytes, leftBytes } = read();
    if (freeBytes === undefined || leftBytes === undefined) {
      if (!isUnread) log("memory-unreadable");
      isUnread = true;
      return undefined;
    }
    isUnread = false;
    const nowMs = clock.now();
    const young = [...shares].filter(
      ({ launchedAtMs }) =>
        launchedAtMs === undefined || nowMs - launchedAtMs < WARM_MS,
    );
    const spare =
      Math.min(freeBytes, leftBytes ?? Infinity) -
      (keepFreeMiB + young.length * perAgentMiB) * MIB;
    // The running agents stay, and count as long as they run.
    return running + Math.max(0, Math.floor(spare / (perAgentMiB * MIB)));
  }

  /** Lower at once, raise only to what the whole wait held. */
  function settle(next: number, nowMs: number): number {
    if (agents === undefined || next < agents) {
      rising = undefined;
      return next;
    }
    if (next === agents) {
      rising = undefined;
      return agents;
    }
    if (!rising) rising = { sinceMs: nowMs, lowest: next };
    rising.lowest = Math.min(rising.lowest, next);
    if (nowMs - rising.sinceMs < RAISE_MS) return agents;
    const raised = rising.lowest;
    rising = undefined;
    return raised;
  }

  return {
    /** Read again. `running` is how many agents run now. An unreadable file
     * keeps the last number, and room must last a whole wait again. */
    sample(running: number) {
      const next = current(running);
      if (next === undefined) {
        rising = undefined;
        return;
      }
      const before = agents;
      agents = settle(next, clock.now());
      if (agents === before) return;
      log("memory-room", {
        agents,
        ...(before === undefined ? {} : { before }),
      });
      changed();
    },
    /** How many agents memory holds, or nothing when it limits none. */
    agents: () => agents,
    admits: (running: number) => agents === undefined || running < agents,
    /** An agent takes its place. Its memory is held back until it has run
     * for a while. */
    hold() {
      const share: { launchedAtMs?: number } = {};
      shares.add(share);
      return {
        launched() {
          share.launchedAtMs ??= clock.now();
        },
        release() {
          shares.delete(share);
        },
      };
    },
  };
}

export type MemoryRoom = ReturnType<typeof memoryRoom>;
