// Scope: how fast this host writes while it prepares workspaces. A checkout
// and an install that copies every package write as fast as they can, and a
// program that writes little and flushes often, such as a Hub on the same
// disk, then waits for seconds. systemd gives a person's units no controller
// for input and output. So whatever prepares a workspace runs in a control
// group of its own below the dispatcher's unit, and is stopped for a moment
// whenever this host's preparations together are ahead of their rate. All of
// it only where the host's file names a rate.
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isInUnit, ProgramFailed, startIn, unitGroup } from "./process.ts";

const MIB = 1024 * 1024;
const LOOK_MS = 2;
/** What may be written at once after a rest, in seconds of the rate. */
const AHEAD_SECONDS = 0.05;
const LONGEST_STOP_MS = 1_000;

type Log = (event: string, details: object) => void;

/** Where the programs of one preparation run until it is disposed. */
export interface PacedGroup extends Disposable {
  /** The command that runs `program` in this group from its first moment. */
  readonly within: (program: string, args: readonly string[]) => string[];
  /** What all preparations of the host together are held to. */
  readonly mibPerSecond: number;
}

/** Counts writes against a rate, and says how long to stop after them. */
export function writeBudget(bytesPerSecond: number, startMs: number) {
  const most = bytesPerSecond * AHEAD_SECONDS;
  let left = most;
  let lastMs = startMs;
  return (bytes: number, nowMs: number): number => {
    const earned = ((nowMs - lastMs) / 1_000) * bytesPerSecond;
    left = Math.min(most, left + earned) - bytes;
    lastMs = nowMs;
    return left >= 0
      ? 0
      : Math.min(LONGEST_STOP_MS, (-left / bytesPerSecond) * 1_000);
  };
}

const GONE = ["ENOENT", "ESRCH", "ENODEV"];

/** Nothing when the process or its group ended meanwhile. */
function readIfThere(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== undefined && GONE.includes(code)) return "";
    throw error;
  }
}

const writtenBy = (pid: string): number | undefined => {
  const said = /^write_bytes: (\d+)$/m.exec(readIfThere(`/proc/${pid}/io`));
  return said ? Number(said[1]) : undefined;
};

/** The kernel refuses the count of a process for the moment in which it ends.
 * One that refuses it for this many looks goes on and is not counted. */
const REFUSED_LOOKS = 100;

/** What the processes of a group wrote since the last call. A process that
 * ends leaves its count to the parent that waits for it, so what counts is
 * the sum of all, which falls for a moment in between. Only what the first
 * process of the group writes after the last look before its end is missed.
 * `uncounted` hears why a process that goes on cannot be counted. */
export function writesOf(
  group: string,
  uncounted: (error: unknown) => void,
  countOf: (pid: string) => number | undefined = writtenBy,
): () => number {
  let known = new Set<string>();
  let refused = new Map<string, number>();
  let most = 0;
  return () => {
    const pids = readIfThere(join(group, "cgroup.procs"))
      .split("\n")
      .filter(Boolean);
    // The next program of a preparation starts its count anew.
    if (!pids.some((pid) => known.has(pid))) most = 0;
    known = new Set(pids);
    const refusing = new Map<string, number>();
    let sum = 0;
    for (const pid of pids)
      try {
        sum += countOf(pid) ?? 0;
      } catch (error) {
        const looks = (refused.get(pid) ?? 0) + 1;
        refusing.set(pid, looks);
        if (looks === REFUSED_LOOKS) uncounted(error);
      }
    refused = refusing;
    const bytes = Math.max(0, sum - most);
    most = Math.max(most, sum);
    return bytes;
  };
}

/** Stop and start a group so that `spend` allows what it writes, until the
 * answer is called. `failed` hears why some or all of it is not held. */
export function hold(
  group: string,
  spend: ReturnType<typeof writeBudget>,
  failed: (error: unknown) => void,
): () => void {
  const writes = writesOf(group, failed);
  let isStopped = false;
  const stop = (stops: boolean) => {
    if (stops !== isStopped)
      writeFileSync(join(group, "cgroup.freeze"), stops ? "1" : "0");
    isStopped = stops;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    try {
      // Another preparation may have written meanwhile, so a stopped group
      // goes on only once the rate holds for all.
      const stopMs = spend(writes(), performance.now());
      stop(stopMs > 0);
      timer = setTimeout(look, Math.max(LOOK_MS, stopMs));
    } catch (error) {
      stop(false);
      failed(error);
    }
  };
  // A kernel without a freezer says so here.
  stop(true);
  look();
  return () => {
    clearTimeout(timer);
    stop(false);
  };
}

/** Opens groups below `parent()` whose programs share one rate. Where that
 * cannot be, they run without it, and `log` says so once. */
export function pacedGroups(
  parent: () => string,
  mibPerSecond: number,
  log: Log,
): () => PacedGroup | undefined {
  const spend = writeBudget(mibPerSecond * MIB, performance.now());
  let opened = 0;
  let isNamed = false;
  const unavailable = (error: unknown) => {
    if (!isNamed) log("preparation-pace-unavailable", { reason: `${error}` });
    isNamed = true;
  };
  return () => {
    let group: string | undefined;
    try {
      if (writtenBy("self") === undefined)
        throw new ProgramFailed(
          "This kernel does not count what a process writes",
        );
      opened += 1;
      const at = join(parent(), `prepare-${opened}`);
      mkdirSync(at);
      group = at;
      const letGo = hold(at, spend, unavailable);
      return {
        within: (program, args) => startIn(at, program, args),
        mibPerSecond,
        [Symbol.dispose]() {
          letGo();
          remove(at);
        },
      };
    } catch (error) {
      if (group) remove(group);
      unavailable(error);
      return undefined;
    }
  };
}

/** A program that Git leaves behind, such as its file monitor, keeps its
 * group, which goes with the unit then. It is not held back any more. */
function remove(group: string): void {
  try {
    rmdirSync(group);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "EBUSY" && code !== "ENOENT") throw error;
  }
}

let open: () => PacedGroup | undefined = () => undefined;

/** Hold every later preparation of this process to one rate together, or none
 * without a rate. Call it once the dispatcher has moved out of its unit's group
 * (process.ts). */
export function pacePreparations(
  mibPerSecond: number | undefined,
  log: Log,
): void {
  if (mibPerSecond !== undefined && isInUnit())
    open = pacedGroups(unitGroup, mibPerSecond, log);
}

/** A group for one preparation, or nothing where this host has no rate. */
export const openPacedGroup = (): PacedGroup | undefined => open();
