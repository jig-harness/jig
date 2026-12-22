/** Revalidated POSIX process-tree capture and signalling for cancellation. */
import { errnoCode, swallow } from "./errors.ts";
import {
  preciseLinuxSubtree,
  processTableSync,
  type ProcessRow,
} from "./process-table.ts";

export interface PosixRootTarget {
  pid: number;
  stillOwned: () => boolean;
  fallbackKill?: (signal: NodeJS.Signals) => void;
}

export interface PosixCancellationDeps {
  table?: () => ProcessRow[] | null;
  enrich?: (rows: ProcessRow[], seeds: Iterable<number>) => ProcessRow[];
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  selfPid?: number;
}

export interface PosixCancellationTracker {
  captureOnLeaderExit: (rootPid: number) => void;
  markLeaderExited: (rootPid: number) => void;
  signal: (roots: readonly PosixRootTarget[], signal: NodeJS.Signals) => void;
}

interface VerifiedProcess {
  pid: number;
  start: string;
  pgid: number;
}

interface ProcessIndex {
  byPid: Map<number, ProcessRow>;
  byPgid: Map<number, ProcessRow[]>;
  children: Map<number, ProcessRow[]>;
  ownPgid: number | undefined;
  selfPid: number;
}

interface TrackerState {
  witnessed: Map<number, VerifiedProcess>;
  rootStarts: Map<number, string>;
  leaderExited: Set<number>;
  unreadableExitRoots: Set<number>;
}

/** Whether any process is left in the group `pgid` leads. */
export function groupAlive(pgid: number | undefined): boolean {
  if (pgid === undefined) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM: a member exists that this process may not signal.
    return errnoCode(error) === "EPERM";
  }
}

function pushMap(
  map: Map<number, ProcessRow[]>,
  key: number,
  row: ProcessRow,
): void {
  let list = map.get(key);
  if (list === undefined) {
    list = [];
    map.set(key, list);
  }
  list.push(row);
}

function indexRows(rows: readonly ProcessRow[], selfPid: number): ProcessIndex {
  const byPid = new Map<number, ProcessRow>();
  const byPgid = new Map<number, ProcessRow[]>();
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    if (!byPid.has(row.pid)) byPid.set(row.pid, row);
    pushMap(byPgid, row.pgid, row);
    pushMap(children, row.ppid, row);
  }
  return {
    byPid,
    byPgid,
    children,
    ownPgid: byPid.get(selfPid)?.pgid,
    selfPid,
  };
}

function candidateSeedPids(
  rows: readonly ProcessRow[],
  rootPids: ReadonlySet<number>,
  witnessed: ReadonlyMap<number, VerifiedProcess>,
): Set<number> {
  const seeds = new Set<number>(rootPids);
  const pgids = new Set<number>(rootPids);
  for (const entry of witnessed.values()) {
    seeds.add(entry.pid);
    if (entry.pgid > 0) pgids.add(entry.pgid);
  }
  for (const row of rows) {
    if (pgids.has(row.pgid)) seeds.add(row.pid);
  }
  return seeds;
}

function addGroupMembers(
  seeds: Set<number>,
  pgid: number,
  index: ProcessIndex,
): void {
  if (pgid <= 0 || pgid === index.ownPgid) return;
  for (const member of index.byPgid.get(pgid) ?? []) {
    if (member.pid !== index.selfPid && member.start !== "")
      seeds.add(member.pid);
  }
}

function revalidateWitnesses(
  witnessed: Map<number, VerifiedProcess>,
  index: ProcessIndex,
): Set<number> {
  const seeds = new Set<number>();
  for (const [pid, rec] of [...witnessed.entries()]) {
    const current = index.byPid.get(pid);
    if (!current || current.start === "" || current.start !== rec.start) {
      witnessed.delete(pid);
      continue;
    }
    seeds.add(pid);
    addGroupMembers(seeds, current.pgid, index);
  }
  return seeds;
}

function seedRoot(
  root: PosixRootTarget,
  index: ProcessIndex,
  seeds: Set<number>,
  state: TrackerState,
  captureExit: boolean,
): void {
  const leader = index.byPid.get(root.pid);
  if (leader !== undefined) {
    if (leader.ppid !== index.selfPid) {
      state.leaderExited.add(root.pid);
      return;
    }
    const previous = state.rootStarts.get(root.pid);
    if (previous !== undefined && leader.start !== previous) return;
    if (leader.start !== "") {
      state.rootStarts.set(root.pid, leader.start);
      seeds.add(leader.pid);
      addGroupMembers(seeds, root.pid, index);
    }
    return;
  }
  if (
    captureExit ||
    (!state.leaderExited.has(root.pid) &&
      !state.rootStarts.has(root.pid) &&
      root.stillOwned())
  ) {
    addGroupMembers(seeds, root.pid, index);
  }
}

function enqueueDescendants(
  row: ProcessRow,
  index: ProcessIndex,
  queue: number[],
  groups: Set<number>,
  directPids: Set<number>,
): void {
  if (row.pgid > 0 && row.pgid !== index.ownPgid) {
    groups.add(row.pgid);
    for (const member of index.byPgid.get(row.pgid) ?? [])
      queue.push(member.pid);
  } else {
    directPids.add(row.pid);
  }
  for (const child of index.children.get(row.pid) ?? []) queue.push(child.pid);
}

function collectTargets(
  seeds: Set<number>,
  index: ProcessIndex,
  witnessed: Map<number, VerifiedProcess>,
): { groups: Set<number>; directPids: Set<number> } {
  const groups = new Set<number>();
  const directPids = new Set<number>();
  const queue = [...seeds];
  const seen = new Set<number>();
  for (let i = 0; i < queue.length; i++) {
    const pid = queue[i] as number;
    if (seen.has(pid) || pid === index.selfPid) continue;
    seen.add(pid);
    const row = index.byPid.get(pid);
    if (!row || row.start === "") continue;
    witnessed.set(pid, { pid, start: row.start, pgid: row.pgid });
    enqueueDescendants(row, index, queue, groups, directPids);
  }
  return { groups, directPids };
}

function tryKill(
  kill: (pid: number, signal: NodeJS.Signals) => void,
  target: number,
  signal: NodeJS.Signals,
): boolean {
  try {
    kill(target, signal);
    return true;
  } catch (error) {
    if (errnoCode(error) !== "ESRCH")
      swallow(error, "POSIX cancellation signal could not be delivered");
    return false;
  }
}

/** Signal a single process group or pid, swallowing expected ESRCH/delivery errors. */
export function signalProcessGroup(
  pgid: number,
  signal: NodeJS.Signals,
): boolean {
  return tryKill(
    (target, sig) => {
      process.kill(target, sig);
    },
    -pgid,
    signal,
  );
}

function needsRootFallback(
  root: PosixRootTarget,
  index: ProcessIndex,
  state: TrackerState,
  signalledGroups: ReadonlySet<number>,
  signalledPids: ReadonlySet<number>,
): boolean {
  if (!root.stillOwned()) return false;
  const leader = index.byPid.get(root.pid);
  if (leader === undefined) return !state.rootStarts.has(root.pid);
  if (leader.ppid !== index.selfPid) return false;
  return !signalledGroups.has(leader.pgid) && !signalledPids.has(leader.pid);
}

function deliverSignals(
  roots: readonly PosixRootTarget[],
  index: ProcessIndex,
  state: TrackerState,
  targets: { groups: Set<number>; directPids: Set<number> },
  kill: (pid: number, signal: NodeJS.Signals) => void,
  signal: NodeJS.Signals,
): void {
  const signalledGroups = new Set<number>();
  const signalledPids = new Set<number>();
  for (const pgid of targets.groups) {
    if (tryKill(kill, -pgid, signal)) signalledGroups.add(pgid);
  }
  for (const pid of targets.directPids) {
    if (tryKill(kill, pid, signal)) signalledPids.add(pid);
  }
  for (const root of roots) {
    if (needsRootFallback(root, index, state, signalledGroups, signalledPids))
      root.fallbackKill?.(signal);
  }
}

function signalWithoutSnapshot(
  roots: readonly PosixRootTarget[],
  kill: (pid: number, signal: NodeJS.Signals) => void,
  signal: NodeJS.Signals,
  unreadableExitRoots: Set<number>,
): void {
  for (const root of roots) {
    const owned = root.stillOwned();
    const unreadableExit = unreadableExitRoots.delete(root.pid);
    if (!owned && !unreadableExit) continue;
    if (!tryKill(kill, -root.pid, signal) && owned) root.fallbackKill?.(signal);
  }
}

function collectSnapshot(
  raw: ProcessRow[],
  roots: readonly PosixRootTarget[],
  state: TrackerState,
  enrichRows: (rows: ProcessRow[], seeds: Iterable<number>) => ProcessRow[],
  selfPid: number,
  captureExit: boolean,
) {
  const rootPids = new Set(roots.map((root) => root.pid));
  for (const pid of rootPids) state.unreadableExitRoots.delete(pid);
  const rows = enrichRows(
    raw,
    candidateSeedPids(raw, rootPids, state.witnessed),
  );
  const index = indexRows(rows, selfPid);
  const seeds = revalidateWitnesses(state.witnessed, index);
  for (const root of roots) seedRoot(root, index, seeds, state, captureExit);
  return { index, targets: collectTargets(seeds, index, state.witnessed) };
}

/**
 * Tracks owned POSIX process trees across SIGTERM and SIGKILL escalation:
 * refreshes newly spawned descendants on each signal, retains verified
 * witnesses when a group leader exits while members survive, revalidates
 * creation identities before signalling captured descendants, and falls back
 * to the individual child handle when a group signal fails.
 */
export function createPosixCancellationTracker(
  deps: PosixCancellationDeps = {},
): PosixCancellationTracker {
  const readTable = deps.table ?? processTableSync;
  const enrichRows =
    deps.enrich ??
    (deps.table ? (rows: ProcessRow[]) => rows : preciseLinuxSubtree);
  const kill =
    deps.kill ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
  const selfPid = deps.selfPid ?? process.pid;
  const state: TrackerState = {
    witnessed: new Map(),
    rootStarts: new Map(),
    leaderExited: new Set(),
    unreadableExitRoots: new Set(),
  };

  return {
    captureOnLeaderExit(rootPid: number): void {
      state.leaderExited.add(rootPid);
      const raw = readTable();
      if (raw === null) {
        state.unreadableExitRoots.add(rootPid);
        return;
      }
      collectSnapshot(
        raw,
        [{ pid: rootPid, stillOwned: () => false }],
        state,
        enrichRows,
        selfPid,
        true,
      );
    },
    markLeaderExited(rootPid: number): void {
      state.leaderExited.add(rootPid);
      state.unreadableExitRoots.delete(rootPid);
    },
    signal(roots: readonly PosixRootTarget[], signal: NodeJS.Signals): void {
      if (roots.length === 0) return;
      const raw = readTable();
      if (raw === null) {
        signalWithoutSnapshot(roots, kill, signal, state.unreadableExitRoots);
        return;
      }
      const { index, targets } = collectSnapshot(
        raw,
        roots,
        state,
        enrichRows,
        selfPid,
        false,
      );
      deliverSignals(roots, index, state, targets, kill, signal);
    },
  };
}
