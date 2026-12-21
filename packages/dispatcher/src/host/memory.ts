// Scope: how many agents this host's memory holds, as the operator sized one
// agent and what must stay free. The host reads its free memory and what is
// left of its service's own limit before each claim. A shortage lowers the
// count at once; room raises it only after it lasted a few minutes. Running
// agents are never ended for it: it only keeps new ones from starting.
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
  /** What is left of the service's own limit, when it has one. */
  readonly leftBytes?: number;
}

const MIB = 1024 * 1024;
/** A new agent may not use its memory yet. Until then the host holds it back. */
export const WARM_MS = 120_000;
/** How long room must last before the host takes more. */
export const RAISE_MS = 180_000;

/** A file that is missing or may not be read gives nothing. */
const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    return undefined;
  }
};

/** A `name value` line of `/proc/meminfo` or `memory.stat`. */
function field(text: string | undefined, name: string): number | undefined {
  const found = text?.match(new RegExp(`^${name}:?\\s+(\\d+)`, "m"));
  return found ? Number(found[1]) : undefined;
}

/** What is left below the limit of this process's own cgroup (version 2).
 * Cache it could drop counts as free, as the kernel reclaims it first. */
function leftInGroup(root: string): number | undefined {
  const own = readText(join(root, "proc/self/cgroup"))?.match(/^0::(\/.*)$/m);
  if (!own) return undefined;
  const group = join(root, "sys/fs/cgroup", own[1] ?? "");
  const max = readText(join(group, "memory.max"))?.trim();
  const current = Number(readText(join(group, "memory.current")));
  if (!max || !/^\d+$/.test(max) || !Number.isFinite(current)) return undefined;
  const cache = field(readText(join(group, "memory.stat")), "inactive_file");
  return Math.max(0, Number(max) - Math.max(0, current - (cache ?? 0)));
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
  const starts = new Set<{ readonly atMs: number }>();
  /** How many agents memory holds, those running too. None before a first
   * reading: then memory limits nothing. */
  let agents: number | undefined;
  let rising: { readonly sinceMs: number; lowest: number } | undefined;
  let isUnread = false;

  /** What the reading holds now, or nothing when no figure can be read. */
  function current(running: number): number | undefined {
    const { freeBytes, leftBytes } = read();
    const known = [freeBytes, leftBytes].filter((each) => each !== undefined);
    if (known.length === 0) {
      if (!isUnread) log("memory-unreadable");
      isUnread = true;
      return undefined;
    }
    isUnread = false;
    const nowMs = clock.now();
    const young = [...starts].filter(({ atMs }) => nowMs - atMs < WARM_MS);
    const spare =
      Math.min(...known) - (keepFreeMiB + young.length * perAgentMiB) * MIB;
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
     * keeps the last number. */
    sample(running: number) {
      const next = current(running);
      if (next === undefined) return;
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
    /** An agent takes its place. Its memory is held back until it may use
     * it. Returns what ends that. */
    started() {
      const start = { atMs: clock.now() };
      starts.add(start);
      return () => {
        starts.delete(start);
      };
    },
  };
}

export type MemoryRoom = ReturnType<typeof memoryRoom>;
