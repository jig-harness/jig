/**
 * Finding, on Windows, what a pass left running.
 *
 * Windows has neither `/proc` nor POSIX process groups, so the token and
 * group scans in `pass-processes.ts` cannot look for a pass's descendants.
 * The process tree the driver followed while the pass ran
 * (`windows-pass-tree.ts`) answers instead. Every scan reads the process table
 * again and follows the tree on, so a process that a leftover starts meanwhile
 * is found too. A process that may be the pass's withholds the answer, and the
 * caller keeps the locks. Nothing is ended here: Windows signals a bare pid,
 * and no Windows host has shown that this tree names only the pass's own.
 */
import {
  processStartMs,
  processTable,
  type ProcessRow,
} from "../../../../../../../plugin/shared/process-table.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import {
  followWindowsPass,
  isSystem,
  type WindowsPassLeft,
  type WindowsPassTree,
} from "./windows-pass-tree.ts";

/** What a scan found, or why it could not answer. */
export type WindowsPassScan = { tasks: ProcessRow[] } | { unknown: string };

interface FollowedPass {
  rootPid: number;
  tree: WindowsPassTree;
  /** Readings take turns: the tree takes snapshots in the order they were made. */
  turn: Promise<unknown>;
}

let followed: FollowedPass | null = null;

/** Forget the previous pass: its tree must never answer for the next one. */
export function forgetWindowsPass(): void {
  followed = null;
}

/** Follow the pass just spawned as `rootPid`, called after `spawnedMs`. */
export function trackWindowsPass(
  rootPid: number,
  spawnedMs: number,
  rootExitedMs: () => number | null,
): void {
  followed = {
    rootPid,
    tree: followWindowsPass(rootPid, spawnedMs, rootExitedMs),
    turn: Promise.resolve(),
  };
}

/** Take in one snapshot of the running pass; `null` when none is followed. */
export function observeWindowsPass(
  rows: readonly ProcessRow[],
  askedMs: number,
): WindowsPassLeft | null {
  return followed?.tree.observe(rows, askedMs) ?? null;
}

function programName(row: ProcessRow): string {
  const first = row.args.trim().split(/\s+/)[0] ?? "";
  return first.split(/[\\/]/).at(-1) || "program unreadable";
}

/** What the pass of `rootPid` still has running, from a fresh process table. */
export async function scanWindowsPass(
  rootPid: number | undefined,
  table: () => Promise<ProcessRow[] | null> = processTable,
): Promise<WindowsPassScan> {
  const pass = followed;
  if (pass === null || pass.rootPid !== rootPid)
    return { unknown: "the pass's process tree was not observed while it ran" };
  const reading = pass.turn.then(async () => {
    const askedMs = currentMs();
    const rows = await table();
    return rows && pass.tree.observe(rows, askedMs);
  });
  pass.turn = reading.catch(() => null);
  const left = await reading;
  if (left === null) return { unknown: "the process listing failed" };
  if (left.uncertain.length === 0) return { tasks: left.tasks };
  const named = left.uncertain.map(
    (row) => `pid ${row.pid} (${programName(row)})`,
  );
  return {
    unknown: `possible pass processes could not be ruled out: ${named.join(", ")}`,
  };
}

/** The pid of Windows's own System process, on every boot. */
const SYSTEM_PID = 4;

/**
 * Whether the host has restarted since `atMs`. The session manager, which the
 * System process starts at boot, runs until the host stops, so its date shows
 * the boot: without a dated process of the System's the answer is withheld.
 * So it is while anything listed is older or has no readable date.
 */
export async function windowsRestartedSince(
  atMs: number,
  table: () => Promise<ProcessRow[] | null> = processTable,
): Promise<boolean> {
  const rows = (await table()) ?? [];
  return (
    rows.some((row) => row.ppid === SYSTEM_PID && row.start !== "") &&
    rows.every((row) => isSystem(row) || processStartMs(row.start) > atMs)
  );
}
