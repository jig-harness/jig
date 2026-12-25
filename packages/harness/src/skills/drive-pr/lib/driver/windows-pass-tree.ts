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

const keyOf = (row: { pid: number; start: string }): string =>
  `${row.pid}:${row.start}`;

/** Names a process whose creation date cannot be read. */
export const undatedKey = (row: { pid: number; ppid: number }): string =>
  `${row.pid}:${row.ppid}`;

/** Creation dates share one fixed UTC format, so text order is time order. */
const createdBefore = (parent: Seen, child: ProcessRow): boolean =>
  parent.start === ""
    ? parent.startMs <= processStartMs(child.start)
    : parent.start <= child.start;

/**
 * Follow the pass whose root process is `rootPid`, spawned after `spawnedMs`.
 * `rootExitedMs` answers when its exit was noticed, `null` while the driver
 * still holds it: Windows cannot reuse the PID before then. `undatedBefore`
 * names (`undatedKey`) the processes without a creation date that ran before
 * the pass did.
 */
export function followWindowsPass(
  rootPid: number,
  spawnedMs: number,
  rootExitedMs: () => number | null,
  undatedBefore: ReadonlySet<string> = new Set(),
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
  let first = true;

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

  const admitUndated = (row: ProcessRow, owner: Owner): void => {
    seen.push({
      pid: row.pid,
      ppid: row.ppid,
      start: "",
      startMs: owner === "other" ? Number.POSITIVE_INFINITY : root.startMs,
      owner,
      aliveMs: root.startMs,
      present: true,
    });
  };

  /**
   * Whether somebody else's process started `row`, listed for the first time
   * without a creation date: its creator's PID has had one holder since before
   * `row` was created, either since before the pass or since the last look
   * (`held`), which did not list `row`.
   */
  const startedByOther = (
    row: ProcessRow,
    held: ReadonlySet<Seen>,
  ): boolean => {
    if (row.ppid === 0) return true;
    const creator = seen.find((s) => s.pid === row.ppid && s.present);
    return (
      creator?.owner === "other" &&
      (held.has(creator) || creator.startMs < root.startMs)
    );
  };

  /**
   * A row without a creation date cannot be bound to the pass. It is ruled out
   * only when somebody else's process is shown to have started it, or when no
   * pass process was left that could have. Otherwise it is `unknown`, and
   * stays so once its date reads.
   */
  const admitUnreadable = (
    rows: readonly ProcessRow[],
    held: ReadonlySet<Seen>,
  ): void => {
    const listed = new Set(seen.filter((s) => s.present).map((s) => s.pid));
    const could = passCouldStart();
    for (const row of rows) {
      if (row.start !== "" || listed.has(row.pid)) continue;
      const other = !could || startedByOther(row, held);
      admitUndated(row, other ? "other" : "unknown");
    }
  };

  /**
   * A process ruled out without a date says nothing of a later one at its PID,
   * so it stands only while the same undated row is listed.
   */
  const refreshUndatedOther = (
    s: Seen,
    row: ProcessRow | undefined,
    askedMs: number,
  ): void => {
    s.present = s.start === "" && row?.start === "" && row.ppid === s.ppid;
    if (s.present) s.startMs = Math.min(s.startMs, askedMs);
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
      if (s.owner === "other" && (s.start === "" || row?.start === "")) {
        refreshUndatedOther(s, row, askedMs);
        continue;
      }
      if (row !== undefined) bindStart(s, row, exited);
      s.present = stillListed(s, row, exited);
      if (s.present) s.aliveMs = Math.max(s.aliveMs, askedMs);
    }
    if (exited !== null) root.aliveMs = exited;
  };

  /** Rule out what already ran, undated, before the pass did. */
  const admitUndatedBefore = (rows: readonly ProcessRow[]): void => {
    for (const row of rows)
      if (row.start === "" && undatedBefore.has(undatedKey(row)))
        admitUndated(row, "other");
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
      if (first) admitUndatedBefore(rows);
      first = false;
      admitNew(rows, askedMs);
      admitUnreadable(rows, held);
      return leftIn(byPid);
    },
  };
}
