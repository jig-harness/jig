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
 *   child was created.
 * - `other`: its creator is somebody else's by the same evidence, or no pass
 *   process was left that could have started it.
 * - `unknown`: neither can be shown. It is never called gone.
 */
import {
  processStartMs,
  type ProcessRow,
} from "../../../../../../../plugin/shared/process-table.ts";

type Owner = "pass" | "other" | "unknown";

interface Seen {
  pid: number;
  ppid: number;
  start: string;
  /** Without a creation date, the bound that claims least for its owner. */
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

/**
 * The system's own process, which no other one created: it runs from the boot
 * on, so it holds its PID also when no creation date tells.
 */
export const isSystem = (row: ProcessRow): boolean =>
  row.start === "" && row.ppid === 0 && row.reusedPpid === undefined;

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
    ppid: 0,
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

  /** Whether a process that may be the pass's was left to start another. */
  const passCouldStart = (): boolean => seen.some((s) => s.owner !== "other");

  const predatesRoot = (row: ProcessRow): boolean =>
    processStartMs(row.start) < root.startMs ||
    (root.start !== "" && row.start < root.start);

  const ownerOf = (row: ProcessRow): Owner => {
    if (predatesRoot(row)) return "other";
    const startMs = processStartMs(row.start);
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
    return passCouldStart() ? "unknown" : "other";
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
        ppid: row.ppid,
        start: row.start,
        startMs: processStartMs(row.start),
        owner: ownerOf(row),
        aliveMs: askedMs,
        present: true,
      });
    };
    for (const row of rows) if (waiting.get(row.pid) === row) admit(row);
  };

  const admitUndated = (
    row: ProcessRow,
    owner: Owner,
    startMs: number,
  ): void => {
    seen.push({
      pid: row.pid,
      ppid: row.ppid,
      start: "",
      startMs,
      owner,
      aliveMs: root.startMs,
      present: true,
    });
  };

  /**
   * Whether somebody else's process started `row`, which has no creation date:
   * its creator's PID has had one holder, whose own date reads, since before
   * the pass or since the last look (`held`). A `row` already listed then was
   * ruled out by that look, or is not asked about again.
   */
  const startedByOther = (
    row: ProcessRow,
    held: ReadonlySet<Seen>,
  ): boolean => {
    const creator = seen.find((s) => s.pid === row.ppid && s.present);
    return (
      creator?.owner === "other" &&
      (held.has(creator) || creator.startMs < root.startMs)
    );
  };

  /**
   * A row without a creation date cannot be bound to the pass. It is ruled out
   * only when somebody else's process is shown to have started it, or when no
   * pass process was left that could have. Otherwise it is `unknown`, also when
   * it ran before the pass did: a later process with its PID and creator PID
   * looks the same. It stays `unknown` once its date reads.
   */
  const admitUnreadable = (
    rows: readonly ProcessRow[],
    held: ReadonlySet<Seen>,
  ): void => {
    const listed = new Set(seen.filter((s) => s.present).map((s) => s.pid));
    const could = passCouldStart();
    for (const row of rows) {
      if (row.start !== "" || listed.has(row.pid)) continue;
      // Nothing shows since when a stranger's undated process has held its PID,
      // so it is nobody's creator.
      if (!could || startedByOther(row, held))
        admitUndated(row, "other", Number.POSITIVE_INFINITY);
      else admitUndated(row, "unknown", root.startMs);
    }
  };

  /** Bind an identity that could not be read before. */
  const bindStart = (s: Seen, row: ProcessRow, exited: number | null): void => {
    if (s.start !== "" || row.start === "") return;
    if (s === root && !rootListed(row, exited)) return;
    s.start = row.start;
    s.startMs = processStartMs(row.start);
  };

  const stillListed = (
    s: Seen,
    row: ProcessRow | undefined,
    exited: number | null,
  ): boolean =>
    (s === root && exited === null) ||
    row?.start === "" ||
    row?.start === s.start;

  /** Take the known processes into this snapshot and note who is left. */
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
      // A process ruled out without a date says nothing of the next look's: the
      // same PID and creator PID can be another process. That look asks again.
      if (s.owner === "other" && (s.start === "" || row?.start === "")) {
        s.present = false;
        continue;
      }
      if (row !== undefined) bindStart(s, row, exited);
      s.present = stillListed(s, row, exited);
      if (s.present) s.aliveMs = Math.max(s.aliveMs, askedMs);
    }
    if (exited !== null) root.aliveMs = exited;
  };

  /** What `rows` lists of the pass, or of what may be its. */
  const leftIn = (byPid: ReadonlyMap<number, ProcessRow>): WindowsPassLeft => {
    const left: WindowsPassLeft = { tasks: [], uncertain: [] };
    for (const s of seen) {
      const row = byPid.get(s.pid);
      if (!s.present || s.owner === "other" || row === undefined) continue;
      const bound = s.owner === "pass" && row.start !== "";
      (bound ? left.tasks : left.uncertain).push(row);
    }
    return left;
  };

  return {
    observe(rows, askedMs) {
      const byPid = new Map(rows.map((row) => [row.pid, row]));
      refresh(byPid, askedMs, rootExitedMs());
      const held = new Set(seen.filter((s) => s.present));
      for (const row of rows)
        if (isSystem(row)) admitUndated(row, "other", Number.NEGATIVE_INFINITY);
      admitNew(rows, askedMs);
      admitUnreadable(rows, held);
      return leftIn(byPid);
    },
  };
}
