/**
 * Finding and stopping, on Windows, what a pass left running.
 *
 * Windows has neither `/proc` nor POSIX process groups, so the token and
 * group scans in `pass-processes.ts` cannot look for a pass's descendants.
 * The process tree the driver followed while the pass ran
 * (`windows-pass-tree.ts`) answers instead. Every scan, and every round of a
 * stop, reads the process table again and follows the tree on, so a process
 * that a leftover starts meanwhile is found too. A process that may be the
 * pass's withholds the answer, and the caller keeps the locks.
 */
import {
  type ProcessTreeControl,
  signalIdentityTargets,
} from "../../../../../../../plugin/shared/process-tree.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../../../../../plugin/shared/process-table.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import {
  followWindowsPass,
  type WindowsPassLeft,
  type WindowsPassTree,
} from "./windows-pass-tree.ts";

/** What a scan found, or why it could not answer. */
export type WindowsPassScan = { tasks: ProcessRow[] } | { unknown: string };

/** Test seams; production uses the process table and `process.kill`. */
export interface WindowsPassDeps {
  table?: (timeoutSec?: number) => Promise<ProcessRow[] | null>;
  kill?: ProcessTreeControl["kill"];
  pause?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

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

interface Reading {
  rows: ProcessRow[];
  left: WindowsPassLeft;
}

/** Read the process table and follow the tree on; `null` when it is unreadable. */
function readOn(
  pass: FollowedPass,
  deps: WindowsPassDeps,
): Promise<Reading | null> {
  const reading = pass.turn.then(async () => {
    const askedMs = currentMs();
    const rows = await (deps.table ?? processTable)();
    return rows && { rows, left: pass.tree.observe(rows, askedMs) };
  });
  pass.turn = reading.catch(() => null);
  return reading;
}

/** What the pass of `rootPid` still has running, from a fresh process table. */
export async function scanWindowsPass(
  rootPid: number | undefined,
  deps: WindowsPassDeps = {},
): Promise<WindowsPassScan> {
  const pass = followed;
  if (pass === null || pass.rootPid !== rootPid)
    return { unknown: "the pass's process tree was not observed while it ran" };
  const reading = await readOn(pass, deps);
  if (reading === null) return { unknown: "the process listing failed" };
  const { tasks, uncertain } = reading.left;
  if (uncertain.length === 0) return { tasks };
  const named = uncertain.map((row) => `pid ${row.pid} (${programName(row)})`);
  return {
    unknown: `possible pass processes could not be ruled out: ${named.join(", ")}`,
  };
}

/** End `tasks`; the check before each kill also follows the tree on. */
async function endTasks(
  tasks: readonly ProcessRow[],
  deps: WindowsPassDeps,
  deadline: number,
): Promise<void> {
  const pass = followed;
  if (pass === null) return;
  await signalIdentityTargets(tasks, "SIGKILL", {
    table: async () => (await readOn(pass, deps))?.rows ?? null,
    ...(deps.kill === undefined ? {} : { kill: deps.kill }),
    deadline,
  });
}

const STOP_WITNESS_MS = 30_000;
const RETRY_MS = 100;

/**
 * End the pass's leftovers until a fresh scan finds none: `null` then,
 * otherwise why they could not be witnessed gone.
 */
export async function stopWindowsPass(
  rootPid: number | undefined,
  deps: WindowsPassDeps = {},
): Promise<string | { unknown: string } | null> {
  const pause =
    deps.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = currentMs() + (deps.timeoutMs ?? STOP_WITNESS_MS);
  for (;;) {
    const scan = await scanWindowsPass(rootPid, deps);
    if ("tasks" in scan && scan.tasks.length === 0) return null;
    if (currentMs() >= deadline)
      return "unknown" in scan
        ? scan
        : "they could not be witnessed gone after termination";
    if ("tasks" in scan) await endTasks(scan.tasks, deps, deadline);
    await pause(RETRY_MS);
  }
}
