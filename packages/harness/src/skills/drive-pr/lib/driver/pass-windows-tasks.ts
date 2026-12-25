/**
 * Witnessing and stopping, on Windows, what a pass left running.
 *
 * Windows has neither `/proc` nor POSIX process groups, so the POSIX token
 * and group scans in `pass-processes.ts` cannot look for a pass's
 * descendants. The pass's process observation (`driver-observation.ts`),
 * however, captured the pass root's tree by parent links while it ran, and
 * Windows keeps a child's creator PID after its parent exits — so the
 * observed identities plus a final snapshot are a process-tree witness.
 * Anything the observation could not capture or read whole withholds the
 * witness, and the caller keeps the locks: an unregistered child that cannot
 * be ruled out is never treated as gone.
 */
import { basename } from "node:path";
import {
  forceIdentityTargetsAndWitness,
  type ProcessTreeControl,
} from "../../../../../../../plugin/shared/process-tree.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../../../../../plugin/shared/process-table.ts";
import {
  currentPassObservation,
  type PassObservation,
} from "../driver-observation.ts";
import type { PendingTask, PendingPass } from "./pass-processes.ts";

/** What a Windows pass scan found, or why it could not look. */
export type WindowsPassScan = { tasks: PendingTask[] } | { unknown: string };

/** Test seams; production uses the process table and the current observation. */
export interface WindowsPassDeps {
  observation?: () => PassObservation | null;
  table?: (timeoutSec?: number) => Promise<ProcessRow[] | null>;
  kill?: ProcessTreeControl["kill"];
  pause?: ProcessTreeControl["pause"];
  timeoutMs?: number;
}

function programOf(commandLine: string): string {
  const first = commandLine.trim().split(/\s+/)[0] ?? "";
  return basename(first);
}

/**
 * The processes on Windows still carrying an identity the pass observation
 * witnessed, or why no complete answer could be given. Every target whose
 * recorded identity cannot be compared with the process table withholds the
 * scan rather than guessing it gone.
 */
export async function scanWindowsPassTasks(
  pass: PendingPass,
  deps: WindowsPassDeps = {},
): Promise<WindowsPassScan> {
  if (pass.pgid === undefined)
    return { unknown: "the pass had no process to watch on Windows" };
  const observation = (deps.observation ?? currentPassObservation)();
  if (observation === null)
    return { unknown: "the pass's process tree was not observed while it ran" };
  if (!observation.complete)
    return {
      unknown:
        observation.reason === ""
          ? "the pass's process tree could not be witnessed"
          : observation.reason,
    };
  if (observation.targets.length === 0) return { tasks: [] };
  const table = deps.table ?? processTable;
  const rows = await table();
  if (rows === null)
    return {
      unknown:
        "the process table could not be read to look for the pass's processes",
    };
  const tasks: PendingTask[] = [];
  for (const target of observation.targets) {
    if (target.start === "")
      return {
        unknown: `process ${target.pid} was observed without a creation identity`,
      };
    const row = rows.find((candidate) => candidate.pid === target.pid);
    if (row === undefined) continue;
    if (row.start === "")
      return {
        unknown: `process ${target.pid} could not be identified in the process table`,
      };
    if (row.start !== target.start || row.stat.startsWith("Z")) continue;
    tasks.push({
      pid: target.pid,
      command: programOf(row.args),
      pgrp: null,
      start: target.start,
    });
  }
  return { tasks };
}

/**
 * Stop the scanned tasks, witnessed by creation identity; `null` once every
 * one is witnessed gone, otherwise why they could not be.
 */
export async function stopWindowsPassTasks(
  tasks: readonly PendingTask[],
  deps: WindowsPassDeps = {},
): Promise<string | null> {
  if (tasks.length === 0) return null;
  const confirmed = await forceIdentityTargetsAndWitness(tasks, {
    ...(deps.table === undefined ? {} : { table: deps.table }),
    ...(deps.kill === undefined ? {} : { kill: deps.kill }),
    ...(deps.pause === undefined ? {} : { pause: deps.pause }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  return confirmed
    ? null
    : "they could not be witnessed gone after termination";
}
