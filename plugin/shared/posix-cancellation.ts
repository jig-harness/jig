/** Revalidated POSIX process-tree capture and signalling for cancellation. */
import { errnoCode, swallow } from "./errors.ts";
import {
  hasLinuxStartTick,
  isCoarsePosixStart,
  preciseLinuxSubtree,
  processTable,
  processTableSync,
  type ProcessRow,
} from "./process-table.ts";
import { identityPrecisionUnavailable } from "./process-uncertainty.ts";

export interface PosixRootTarget {
  pid: number;
  stillOwned: () => boolean;
  fallbackKill?: (signal: NodeJS.Signals) => void;
}

export interface PosixCancellationDeps {
  table?: () => ProcessRow[] | null;
  asyncTable?: (timeoutSec?: number) => Promise<ProcessRow[] | null>;
  enrich?: (rows: ProcessRow[], seeds: Iterable<number>) => ProcessRow[];
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  selfPid?: number;
  platform?: NodeJS.Platform;
}

export interface PosixCancellationTracker {
  captureOnLeaderExit: (rootPid: number) => void;
  markLeaderExited: (rootPid: number) => void;
  signal: (roots: readonly PosixRootTarget[], signal: NodeJS.Signals) => void;
  descendantsGone: (rootPid: number, timeoutSec?: number) => Promise<boolean>;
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
  uncertainRoots: Set<number>;
  unknownPids: Set<number>;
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

function isSufficientStart(
  start: string,
  requireLinuxTick: boolean,
  platform: NodeJS.Platform,
): boolean {
  if (start === "") return false;
  if (requireLinuxTick) return hasLinuxStartTick(start);
  if (platform === "linux" && isCoarsePosixStart(start)) return false;
  return true;
}

function reachableCandidatePids(
  rows: readonly ProcessRow[],
  rootPids: ReadonlySet<number>,
  witnessed: ReadonlyMap<number, VerifiedProcess>,
  selfPid: number,
): Set<number> {
  const index = indexRows(rows, selfPid);
  const reachable = new Set<number>();
  const queue: number[] = [];
  const enqueue = (pid: number): void => {
    if (pid === selfPid || reachable.has(pid)) return;
    reachable.add(pid);
    queue.push(pid);
  };
  const enqueueGroup = (pgid: number): void => {
    if (pgid <= 0 || pgid === index.ownPgid) return;
    for (const member of index.byPgid.get(pgid) ?? []) enqueue(member.pid);
  };
  for (const pid of rootPids) {
    enqueue(pid);
    enqueueGroup(pid);
  }
  for (const entry of witnessed.values()) {
    enqueue(entry.pid);
    enqueueGroup(entry.pgid);
  }
  for (let i = 0; i < queue.length; i++) {
    const pid = queue[i] as number;
    const row = index.byPid.get(pid);
    if (!row) continue;
    enqueueGroup(row.pgid);
    for (const child of index.children.get(pid) ?? []) enqueue(child.pid);
  }
  return reachable;
}

function enqueueGroupAndChildren(
  row: ProcessRow,
  index: ProcessIndex,
  queue: number[],
): void {
  if (row.pgid > 0 && row.pgid !== index.ownPgid) {
    for (const member of index.byPgid.get(row.pgid) ?? [])
      queue.push(member.pid);
  }
  for (const child of index.children.get(row.pid) ?? []) queue.push(child.pid);
}

function markUnknownSubtree(
  startPid: number,
  index: ProcessIndex,
  unknownPids: Set<number>,
  verifiedPids?: ReadonlySet<number>,
): void {
  const queue = [startPid];
  const seen = new Set<number>();
  for (let i = 0; i < queue.length; i++) {
    const pid = queue[i] as number;
    if (seen.has(pid) || pid === index.selfPid) continue;
    seen.add(pid);
    if (!verifiedPids?.has(pid)) unknownPids.add(pid);
    const row = index.byPid.get(pid);
    if (row) enqueueGroupAndChildren(row, index, queue);
  }
}

function pruneUnknownPids(
  unknownPids: Set<number>,
  index: ProcessIndex,
  verifiedPids?: ReadonlySet<number>,
): void {
  for (const pid of [...unknownPids]) {
    const row = index.byPid.get(pid);
    if (row && !row.stat.startsWith("Z"))
      markUnknownSubtree(pid, index, unknownPids, verifiedPids);
  }
  for (const pid of unknownPids) {
    const row = index.byPid.get(pid);
    if (!row || row.stat.startsWith("Z")) unknownPids.delete(pid);
  }
}

function addGroupMembers(
  seeds: Set<number>,
  pgid: number,
  index: ProcessIndex,
): void {
  if (pgid <= 0 || pgid === index.ownPgid) return;
  for (const member of index.byPgid.get(pgid) ?? []) {
    if (member.pid !== index.selfPid) seeds.add(member.pid);
  }
}

function revalidateWitnesses(
  witnessed: Map<number, VerifiedProcess>,
  index: ProcessIndex,
  sufficient: (start: string) => boolean,
): { seeds: Set<number>; uncertain: boolean } {
  const seeds = new Set<number>();
  let uncertain = false;
  for (const [pid, rec] of [...witnessed.entries()]) {
    const current = index.byPid.get(pid);
    if (!current) {
      witnessed.delete(pid);
      continue;
    }
    if (!sufficient(rec.start)) {
      witnessed.delete(pid);
      uncertain = true;
      continue;
    }
    if (!sufficient(current.start)) {
      if (
        current.start === "" ||
        identityPrecisionUnavailable(rec.start, current.start)
      ) {
        uncertain = true;
      } else {
        witnessed.delete(pid);
      }
      continue;
    }
    if (current.start !== rec.start) {
      witnessed.delete(pid);
      continue;
    }
    seeds.add(pid);
    addGroupMembers(seeds, current.pgid, index);
  }
  return { seeds, uncertain };
}

function seedRoot(
  root: PosixRootTarget,
  index: ProcessIndex,
  seeds: Set<number>,
  state: TrackerState,
  captureExit: boolean,
  sufficient: (start: string) => boolean,
): boolean {
  const leader = index.byPid.get(root.pid);
  if (leader !== undefined) {
    if (captureExit || state.leaderExited.has(root.pid) || !root.stillOwned())
      return false;
    if (leader.ppid !== index.selfPid) {
      state.leaderExited.add(root.pid);
      return false;
    }
    if (!sufficient(leader.start)) {
      markUnknownSubtree(leader.pid, index, state.unknownPids, seeds);
      return false;
    }
    const previous = state.rootStarts.get(root.pid);
    if (previous !== undefined && leader.start !== previous) return false;
    state.rootStarts.set(root.pid, leader.start);
    seeds.add(leader.pid);
    addGroupMembers(seeds, root.pid, index);
    return true;
  }
  if (
    captureExit ||
    (!state.leaderExited.has(root.pid) &&
      !state.rootStarts.has(root.pid) &&
      root.stillOwned())
  ) {
    addGroupMembers(seeds, root.pid, index);
  }
  return false;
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
  unknownPids: Set<number>,
  sufficient: (start: string) => boolean,
): { groups: Set<number>; directPids: Set<number>; uncertain: boolean } {
  const groups = new Set<number>();
  const directPids = new Set<number>();
  const queue = [...seeds];
  const seen = new Set<number>();
  const verified = new Set<number>();
  let uncertain = false;
  for (let i = 0; i < queue.length; i++) {
    const pid = queue[i] as number;
    if (seen.has(pid) || pid === index.selfPid) continue;
    seen.add(pid);
    const row = index.byPid.get(pid);
    if (!row) continue;
    if (!sufficient(row.start)) {
      markUnknownSubtree(pid, index, unknownPids, verified);
      uncertain = true;
      continue;
    }
    unknownPids.delete(pid);
    verified.add(pid);
    witnessed.set(pid, { pid, start: row.start, pgid: row.pgid });
    enqueueDescendants(row, index, queue, groups, directPids);
  }
  return { groups, directPids, uncertain };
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
  sufficient: (start: string) => boolean,
): boolean {
  if (!root.stillOwned() || state.leaderExited.has(root.pid)) return false;
  const leader = index.byPid.get(root.pid);
  if (leader === undefined) return !state.rootStarts.has(root.pid);
  if (leader.ppid !== index.selfPid) return false;
  const previous = state.rootStarts.get(root.pid);
  if (
    previous !== undefined &&
    sufficient(leader.start) &&
    leader.start !== previous
  )
    return false;
  return !signalledGroups.has(leader.pgid) && !signalledPids.has(leader.pid);
}

function deliverSignals(
  roots: readonly PosixRootTarget[],
  index: ProcessIndex,
  state: TrackerState,
  targets: { groups: Set<number>; directPids: Set<number> },
  kill: (pid: number, signal: NodeJS.Signals) => void,
  signal: NodeJS.Signals,
  sufficient: (start: string) => boolean,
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
    if (
      needsRootFallback(
        root,
        index,
        state,
        signalledGroups,
        signalledPids,
        sufficient,
      )
    )
      root.fallbackKill?.(signal);
  }
}

function signalWithoutSnapshot(
  roots: readonly PosixRootTarget[],
  kill: (pid: number, signal: NodeJS.Signals) => void,
  signal: NodeJS.Signals,
  state: TrackerState,
): void {
  for (const root of roots) {
    if (!root.stillOwned() || state.leaderExited.has(root.pid)) continue;
    state.uncertainRoots.add(root.pid);
    if (!tryKill(kill, -root.pid, signal)) root.fallbackKill?.(signal);
  }
}

function collectSnapshot(
  raw: ProcessRow[],
  roots: readonly PosixRootTarget[],
  state: TrackerState,
  enrichRows: (rows: ProcessRow[], seeds: Iterable<number>) => ProcessRow[],
  selfPid: number,
  captureExit: boolean,
  sufficient: (start: string) => boolean,
) {
  const rootPids = new Set(roots.map((root) => root.pid));
  const rows = enrichRows(
    raw,
    reachableCandidatePids(raw, rootPids, state.witnessed, selfPid),
  );
  const index = indexRows(rows, selfPid);
  const revalidated = revalidateWitnesses(state.witnessed, index, sufficient);
  pruneUnknownPids(state.unknownPids, index, revalidated.seeds);
  const seeds = revalidated.seeds;
  const capturedLiveRoots: number[] = [];
  for (const root of roots) {
    if (seedRoot(root, index, seeds, state, captureExit, sufficient))
      capturedLiveRoots.push(root.pid);
  }
  const targets = collectTargets(
    seeds,
    index,
    state.witnessed,
    state.unknownPids,
    sufficient,
  );
  if (!revalidated.uncertain && !targets.uncertain) {
    for (const pid of capturedLiveRoots) state.uncertainRoots.delete(pid);
  }
  return { index, targets };
}

/**
 * Tracks owned POSIX process trees across SIGTERM and SIGKILL escalation:
 * refreshes newly spawned descendants on each signal, retains verified
 * witnesses when a group leader exits while members survive, revalidates
 * creation identities before signalling captured descendants, witnesses
 * captured detached descendants before confirming a stop, and falls back
 * to the individual child handle when a group signal fails.
 */
export function createPosixCancellationTracker(
  deps: PosixCancellationDeps = {},
): PosixCancellationTracker {
  const readTable = deps.table ?? processTableSync;
  const readAsyncTable =
    deps.asyncTable ??
    (deps.table
      ? async () => deps.table?.() ?? null
      : (timeoutSec?: number) => processTable(timeoutSec ?? 5));
  const enrichRows =
    deps.enrich ??
    (deps.table ? (rows: ProcessRow[]) => rows : preciseLinuxSubtree);
  const kill =
    deps.kill ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
  const selfPid = deps.selfPid ?? process.pid;
  const platform = deps.platform ?? process.platform;
  const requireLinuxTick =
    platform === "linux" &&
    deps.table === undefined &&
    deps.enrich === undefined;
  const sufficient = (start: string): boolean =>
    isSufficientStart(start, requireLinuxTick, platform);
  const state: TrackerState = {
    witnessed: new Map(),
    rootStarts: new Map(),
    leaderExited: new Set(),
    uncertainRoots: new Set(),
    unknownPids: new Set(),
  };

  return {
    captureOnLeaderExit(rootPid: number): void {
      state.leaderExited.add(rootPid);
      const raw = readTable();
      if (raw === null) {
        state.uncertainRoots.add(rootPid);
        return;
      }
      collectSnapshot(
        raw,
        [{ pid: rootPid, stillOwned: () => false }],
        state,
        enrichRows,
        selfPid,
        true,
        sufficient,
      );
    },
    markLeaderExited(rootPid: number): void {
      state.leaderExited.add(rootPid);
    },
    signal(roots: readonly PosixRootTarget[], signal: NodeJS.Signals): void {
      if (roots.length === 0) return;
      const raw = readTable();
      if (raw === null) {
        signalWithoutSnapshot(roots, kill, signal, state);
        return;
      }
      const { index, targets } = collectSnapshot(
        raw,
        roots,
        state,
        enrichRows,
        selfPid,
        false,
        sufficient,
      );
      deliverSignals(roots, index, state, targets, kill, signal, sufficient);
    },
    async descendantsGone(
      rootPid: number,
      timeoutSec?: number,
    ): Promise<boolean> {
      const hasDetachedWitnesses = [...state.witnessed.values()].some(
        (entry) => entry.pgid !== rootPid,
      );
      if (
        !state.uncertainRoots.has(rootPid) &&
        state.unknownPids.size === 0 &&
        !hasDetachedWitnesses
      ) {
        return true;
      }
      if (state.uncertainRoots.has(rootPid)) return false;
      const raw = await readAsyncTable(timeoutSec);
      if (raw === null) return false;
      const rows = enrichRows(
        raw,
        reachableCandidatePids(
          raw,
          new Set<number>(),
          state.witnessed,
          selfPid,
        ),
      );
      const index = indexRows(rows, selfPid);
      const revalidated = revalidateWitnesses(
        state.witnessed,
        index,
        sufficient,
      );
      pruneUnknownPids(state.unknownPids, index, revalidated.seeds);
      const collected = collectTargets(
        revalidated.seeds,
        index,
        state.witnessed,
        state.unknownPids,
        sufficient,
      );
      if (
        revalidated.uncertain ||
        collected.uncertain ||
        state.unknownPids.size > 0
      ) {
        return false;
      }
      for (const entry of state.witnessed.values()) {
        if (entry.pgid === rootPid) continue;
        const current = index.byPid.get(entry.pid);
        if (current && !current.stat.startsWith("Z")) return false;
      }
      return true;
    },
  };
}
