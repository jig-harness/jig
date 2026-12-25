/**
 * Which processes of a Windows host belong to one pass.
 *
 * Windows keeps a child's creator PID after the creator exits, and may hand
 * that PID to a stranger. So a parent link proves descent only when the
 * process that held the PID was still running when the child was created. This
 * module follows the process table from the pass's spawn on and gives every
 * process one owner when it first appears:
 *
 * - `pass`: its creator belongs to the pass and was seen running after the
 *   child was created. Only these may be ended.
 * - `other`: its creator is somebody else's by the same evidence, or no pass
 *   process was left that could have started it.
 * - `unknown`: neither can be shown. It is never ended and never called gone.
 */
import {
  processStartMs,
  type ProcessRow,
} from "../../../../../../../plugin/shared/process-table.ts";

type Owner = "pass" | "other" | "unknown";

interface Seen {
  pid: number;
  start: string;
  startMs: number;
  owner: Owner;
  /** A time at which it was certainly still running. */
  aliveMs: number;
  /** Whether the latest snapshot still lists it. */
  present: boolean;
}

/** What the pass still has running in one snapshot. */
export interface WindowsPassLeft {
  tasks: ProcessRow[];
  /** Processes that may be the pass's, which nothing can rule out. */
  uncertain: ProcessRow[];
}

export interface WindowsPassTree {
  /** Take in one process table, asked for at `askedMs`. */
  observe(rows: readonly ProcessRow[], askedMs: number): WindowsPassLeft;
}

/** A creation date can lag the driver's clock by one tick of the system timer. */
const CLOCK_TICK_MS = 20;

const keyOf = (row: { pid: number; start: string }): string =>
  `${row.pid}:${row.start}`;

/** Creation dates share one fixed UTC format, so text order is time order. */
const createdBefore = (parent: Seen, child: ProcessRow): boolean =>
  parent.start === ""
    ? parent.startMs <= processStartMs(child.start)
    : parent.start <= child.start;

/**
 * Follow the pass whose root process is `rootPid`, spawned after `spawnedMs`.
 * `rootExitedMs` answers when its exit was noticed, `null` while the driver
 * still holds it: Windows cannot reuse the PID before then.
 */
export function followWindowsPass(
  rootPid: number,
  spawnedMs: number,
  rootExitedMs: () => number | null,
): WindowsPassTree {
  const root: Seen = {
    pid: rootPid,
    start: "",
    startMs: spawnedMs - CLOCK_TICK_MS,
    owner: "pass",
    aliveMs: spawnedMs,
    present: true,
  };
  let seen: Seen[] = [root];

  /** Whether `row`, at the root's PID, is the root itself. */
  const rootListed = (row: ProcessRow, exited: number | null): boolean => {
    if (exited === null) return true;
    const startMs = processStartMs(row.start);
    return startMs >= root.startMs && startMs <= exited;
  };

  /** The latest process known to have held `pid` when `child` was created. */
  const creatorOf = (pid: number, child: ProcessRow): Seen | undefined =>
    seen
      .filter((s) => s.pid === pid && createdBefore(s, child))
      .reduce<Seen | undefined>(
        (latest, s) =>
          latest === undefined || s.startMs >= latest.startMs ? s : latest,
        undefined,
      );

  const ownerOf = (row: ProcessRow): Owner => {
    const startMs = processStartMs(row.start);
    if (startMs < root.startMs || (root.start !== "" && row.start < root.start))
      return "other";
    const pid = row.reusedPpid ?? row.ppid;
    if (pid === 0) return "other";
    const creator = creatorOf(pid, row);
    if (
      creator !== undefined &&
      (creator.present || startMs <= creator.aliveMs)
    )
      return creator.owner;
    // Its creator lived and died between two snapshots, or its PID may have
    // changed hands there. While the pass could start processes, that is what
    // a descendant of an unseen helper looks like.
    return seen.some((s) => s.owner !== "other") ? "unknown" : "other";
  };

  /** Give each process listed for the first time its owner, creators first. */
  const admitNew = (rows: readonly ProcessRow[], askedMs: number): void => {
    const known = new Set(seen.map(keyOf));
    const waiting = new Map(
      rows
        .filter((row) => row.start !== "" && !known.has(keyOf(row)))
        .map((row) => [row.pid, row]),
    );
    const admit = (row: ProcessRow): void => {
      waiting.delete(row.pid);
      const creator = waiting.get(row.ppid);
      if (creator !== undefined) admit(creator);
      seen.push({
        pid: row.pid,
        start: row.start,
        startMs: processStartMs(row.start),
        owner: ownerOf(row),
        aliveMs: askedMs,
        present: true,
      });
    };
    for (const row of rows) if (waiting.get(row.pid) === row) admit(row);
  };

  /**
   * A row without a creation date cannot be bound to the pass, but its parent
   * link still counts: it is `unknown`, and stays so once its date reads.
   */
  const admitUnreadable = (rows: readonly ProcessRow[]): void => {
    const suspect = new Set(
      seen.filter((s) => s.owner !== "other").map((s) => s.pid),
    );
    const waiting = new Set(
      rows.filter((row) => row.start === "" && !suspect.has(row.pid)),
    );
    for (let before = -1; before !== waiting.size; ) {
      before = waiting.size;
      for (const row of waiting) {
        if (!suspect.has(row.ppid)) continue;
        waiting.delete(row);
        suspect.add(row.pid);
        seen.push({
          pid: row.pid,
          start: "",
          startMs: root.startMs,
          owner: "unknown",
          aliveMs: root.startMs,
          present: true,
        });
      }
    }
  };

  /** Bind identities that could not be read before, then note who is left. */
  const refresh = (
    byPid: ReadonlyMap<number, ProcessRow>,
    askedMs: number,
    exited: number | null,
  ): void => {
    // A process missing from the previous snapshot can have started nothing
    // that this one lists for the first time.
    seen = seen.filter((s) => s.present);
    for (const s of seen) {
      const row = byPid.get(s.pid);
      if (
        row !== undefined &&
        s.start === "" &&
        (s !== root || rootListed(row, exited))
      ) {
        s.start = row.start;
        if (row.start !== "") s.startMs = processStartMs(row.start);
      }
      s.present =
        (row !== undefined && (row.start === "" || row.start === s.start)) ||
        (s === root && exited === null);
      if (s.present) s.aliveMs = Math.max(s.aliveMs, askedMs);
    }
    if (exited !== null) root.aliveMs = exited;
  };

  return {
    observe(rows, askedMs) {
      const byPid = new Map(rows.map((row) => [row.pid, row]));
      refresh(byPid, askedMs, rootExitedMs());
      admitNew(rows, askedMs);
      admitUnreadable(rows);
      const left: WindowsPassLeft = { tasks: [], uncertain: [] };
      for (const s of seen) {
        const row = byPid.get(s.pid);
        if (!s.present || s.owner === "other" || row === undefined) continue;
        const bound = s.owner === "pass" && row.start !== "";
        (bound ? left.tasks : left.uncertain).push(row);
      }
      return left;
    },
  };
}
