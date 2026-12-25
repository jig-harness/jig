/** Inspect and, when positively identified, stop processes left by a review pass. */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename } from "node:path";

import {
  errnoCode,
  swallow,
} from "../../../../../../../plugin/shared/errors.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../../../../../plugin/shared/process-table.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import { KILL_ESCALATE_MS } from "../../../../../../../plugin/shared/drive/proc.ts";
import {
  cgroupOf,
  comparableTicks,
  procFile,
  rootedOutsidePass,
  statOf,
} from "./pass-ancestry.ts";
import { scanWindowsPass } from "./pass-windows-tasks.ts";

/**
 * The variable that carries a review pass's token to everything it starts.
 * It stands outside the `DRIVE_PR_` prefix, which a pass strips from the
 * environment of the tests it runs.
 */
export const PASS_TOKEN_VARIABLE = "JIG_DRIVE_PASS_TOKEN";

/** A fresh token for one review pass. */
export function newPassToken(): string {
  return randomUUID();
}

/** A process a pass left running. */
export interface PendingTask {
  pid: number;
  /**
   * Its program name only, never its arguments, which can carry credentials;
   * `''` when it could not be read.
   */
  command: string;
  /** Its process group; `null` when the scan did not read it. */
  pgrp: number | null;
  /** Its creation identity, which a signal is bound to; `''` when unread. */
  start: string;
}

export interface PendingPass {
  token: string;
  pgid: number | undefined;
  /** Linux creation time in clock ticks since boot. */
  start: number | undefined;
  ancestors?: number[];
  cgroup?: string;
  cgroupNamespace?: string;
}

/**
 * The processes a scan found, or why it could not look. A scan that found
 * some processes but could not inspect others says so in `unknown` too: a
 * process it could not inspect may still be running.
 */
export type PendingScan = { tasks: PendingTask[] } | { unknown: string };

/** How much of a program name the driver prints. */
const COMMAND_CHARS = 80;

/** A command line reduced to its program name, shortened. */
function programOf(commandLine: string): string {
  const first = commandLine.trim().split(/\s+/)[0] ?? "";
  const name = basename(first);
  return name.length > COMMAND_CHARS
    ? `${name.slice(0, COMMAND_CHARS - 1)}…`
    : name;
}

/** `/proc`, or the fixture tree a test points `DRIVE_PR_PROC_ROOT` at. */
const procRoot = (): string => process.env.DRIVE_PR_PROC_ROOT ?? "/proc";

function startTicks(dir: string): number | undefined {
  return comparableTicks(statOf(procFile(dir, "stat") ?? "")?.start ?? "");
}

/** Capture the kernel identity of the actual child while its PID is live. */
export function pendingPassStart(pid: number | undefined): number | undefined {
  if (process.platform !== "linux" || pid === undefined) return undefined;
  return startTicks(`/proc/${pid}`);
}

/** The namespace determines how unified cgroup paths are rendered. */
export function currentCgroupNamespace(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return readlinkSync("/proc/self/ns/cgroup");
  } catch (error) {
    swallow(error, "the current Linux cgroup namespace could not be read");
    return undefined;
  }
}

/** Capture the birth cgroup inherited by the next fork. */
export function pendingPassCgroup(): string | undefined {
  return process.platform === "linux"
    ? cgroupOf(`${procRoot()}/self`)
    : undefined;
}

/** The driver predates the pass, even when the pass exited before its PID was read. */
export function passStartLowerBound(): number | undefined {
  return startTicks(`${procRoot()}/self`);
}

/** What a look at one `/proc` entry found. */
type Carried =
  | { kind: "no" }
  | { kind: "unknown"; reason: string }
  | { kind: "yes"; pgrp: number; start: string };

/** Whether the entry at `dir` belongs to the user the driver runs as. */
function ownedByUs(dir: string): boolean {
  if (typeof process.getuid !== "function") return true;
  // Linux gives non-dumpable processes root-owned proc entries even when
  // their real user is unchanged. Read that user from status when available.
  const realUid = /^Uid:\s+(\d+)/m.exec(procFile(dir, "status") ?? "")?.[1];
  if (realUid !== undefined) return Number(realUid) === process.getuid();
  try {
    return statSync(dir).uid === process.getuid();
  } catch (err) {
    swallow(err, `${dir} could not be inspected`);
    return false;
  }
}

/** The passes whose process group a complete listing showed empty. */
const emptiedGroups = new WeakSet<PendingPass>();

/**
 * The process group that still is the pass's own. A group's number stays
 * taken while it has a member, its leader gone or not; after that the system
 * may hand it to a stranger. So it is the pass's no longer once it was seen
 * empty, or once its leader is a process that started at another time.
 */
function ownGroup(pass: PendingPass): { pgid?: number } | { unknown: string } {
  const { pgid } = pass;
  if (pgid === undefined || emptiedGroups.has(pass)) return {};
  const leader = candidateStat(`${procRoot()}/${pgid}`);
  if (leader === null) return { pgid };
  const ticks =
    typeof leader === "string" ? undefined : comparableTicks(leader.start);
  if (ticks === undefined || pass.start === undefined)
    return {
      unknown: `pid ${pgid}: it cannot be told whether the pass's own process holds it`,
    };
  return ticks === pass.start ? { pgid } : {};
}

/** What a look through `/proc` matches a process against. */
interface Look {
  pass: PendingPass;
  /** The pass's token as an environment entry; `null` when it has none. */
  entry: string | null;
  /** The process group while it is the pass's own (`ownGroup`). */
  pgid: number | undefined;
  /** The pass's cgroup, when this process can compare it. */
  cgroup: string | undefined;
}

/**
 * Whether the live process at `dir` carries the pass's token in its
 * environment or is in the pass's process group. An unreadable process of
 * this user could carry the token if it started at or after the pass.
 */
function carries(
  dir: string,
  stat: ReturnType<typeof candidateStat>,
  { pass, entry, pgid, cgroup }: Look,
): Carried {
  if (stat === null) return { kind: "no" };
  if (typeof stat === "string")
    return ownedByUs(dir) ? { kind: "unknown", reason: stat } : { kind: "no" };
  if (stat.state === "Z") return { kind: "no" };
  const yes: Carried = { kind: "yes", pgrp: stat.pgrp, start: stat.start };
  if (pgid !== undefined && stat.pgrp === pgid) return yes;
  if (entry === null) return { kind: "no" };
  const environ = environOf(dir);
  if (environ === null) return { kind: "no" };
  if (typeof environ !== "string")
    return ownedByUs(dir) &&
      couldDescend(stat.start, pass.start) &&
      !(
        pass.start !== undefined &&
        pass.ancestors !== undefined &&
        rootedOutsidePass(procRoot(), dir, stat, {
          start: pass.start,
          ancestors: pass.ancestors,
          entry,
          // The number it had, also once the group is empty.
          pgid: pass.pgid,
          cgroup,
        })
      )
      ? { kind: "unknown", reason: `environ read failed (${environ.code})` }
      : { kind: "no" };
  return environ.split("\0").includes(entry) ? yes : { kind: "no" };
}

/** Read stat without confusing a gone PID with a failed read of a live one. */
function candidateStat(dir: string): ReturnType<typeof statOf> | string {
  try {
    return (
      statOf(readFileSync(`${dir}/stat`, "utf8")) ?? "stat could not be parsed"
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code === undefined)
      swallow(error, "the pass process stat read failed without a system code");
    return code === "ENOENT" || code === "ESRCH"
      ? null
      : `stat read failed (${code ?? "unknown read error"})`;
  }
}

/**
 * Equal tick values could come from a child spawned in the same tick.
 * Missing or incomparable identities cannot rule a candidate out.
 */
function couldDescend(start: string, passStart: number | undefined): boolean {
  const ticks = comparableTicks(start);
  return passStart === undefined || ticks === undefined || ticks >= passStart;
}

/** The environment's contents, why the read failed, or null when absent. */
function environOf(dir: string): string | { code: string } | null {
  try {
    return readFileSync(`${dir}/environ`, "utf8");
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ESRCH") return null;
    return { code: code ?? "unknown read error" };
  }
}

/** A process's program name from `/proc`. */
function procCommand(dir: string): string {
  return programOf(
    (procFile(dir, "cmdline") ?? "").split("\0").find((p) => p !== "") ??
      procFile(dir, "comm") ??
      "",
  );
}

/** What to look for, and why the pass's process group cannot be judged. */
function lookFor(pass: PendingPass): { look: Look; uninspected: string[] } {
  const { cgroupNamespace, token } = pass;
  const comparable =
    cgroupNamespace !== undefined &&
    cgroupNamespace === currentCgroupNamespace();
  const group = ownGroup(pass);
  const unknown = "unknown" in group;
  return {
    look: {
      pass,
      entry: token === "" ? null : `${PASS_TOKEN_VARIABLE}=${token}`,
      pgid: unknown ? undefined : group.pgid,
      cgroup: comparable ? pass.cgroup : undefined,
    },
    uninspected: unknown ? [group.unknown] : [],
  };
}

/**
 * The live processes carrying the pass's token in their environment or in its
 * process group, read from `/proc`, with the reasons a process of this user
 * could not be inspected; `null` when `/proc` cannot be listed.
 */
function pendingTasksLinux(
  pass: PendingPass,
): { tasks: PendingTask[]; uninspected: string[] } | null {
  let entries: string[];
  try {
    entries = readdirSync(procRoot());
  } catch (err) {
    swallow(err, "the process list could not be read from /proc");
    return null;
  }
  const tasks: PendingTask[] = [];
  const { look, uninspected } = lookFor(pass);
  const stats: ReturnType<typeof candidateStat>[] = [];
  for (const name of entries) {
    const pid = /^[0-9]+$/.test(name) ? Number.parseInt(name, 10) : null;
    if (pid === null || pid === process.pid) continue;
    const dir = `${procRoot()}/${name}`;
    const stat = candidateStat(dir);
    stats.push(stat);
    const found = carries(dir, stat, look);
    if (found.kind === "yes")
      tasks.push({
        pid,
        command: procCommand(dir),
        pgrp: found.pgrp,
        start: found.start,
      });
    else if (found.kind === "unknown")
      uninspected.push(
        `pid ${pid} (${procCommand(dir) || "program unreadable"}): ${found.reason}`,
      );
  }
  const inGroup = (stat: ReturnType<typeof candidateStat>): boolean =>
    typeof stat === "string" || stat?.pgrp === look.pgid;
  if (look.pgid !== undefined && !stats.some(inGroup)) emptiedGroups.add(pass);
  return { tasks, uninspected };
}

/**
 * The live processes a pass left running: by token and process group where
 * `/proc` answers, by process group alone on another POSIX host, and by the
 * process tree followed while the pass ran on Windows.
 */
async function scanPendingTasks(pass: PendingPass): Promise<PendingScan> {
  const { pgid } = pass;
  if (process.platform === "win32") {
    const scan = await scanWindowsPass(pgid);
    return "unknown" in scan ? scan : { tasks: scan.tasks.map(taskOf) };
  }
  const viaProc = pendingTasksLinux(pass);
  if (viaProc !== null)
    return viaProc.uninspected.length > 0
      ? {
          unknown: `possible pass processes could not be inspected: ${viaProc.uninspected.join(", ")}`,
        }
      : { tasks: viaProc.tasks };
  if (process.platform === "linux" && pass.token !== "")
    return {
      unknown: "/proc cannot be listed to check for detached pass processes",
    };
  if (pgid === undefined)
    return { unknown: "the pass had no process group to check" };
  return groupTasks(pgid, await processTable());
}

/** What `ps` lists in process group `pgid`, where no `/proc` shows more. */
function groupTasks(pgid: number, rows: ProcessRow[] | null): PendingScan {
  if (rows === null) return { unknown: "the process listing (ps) failed" };
  const group = rows.filter(
    (row) =>
      row.pgid === pgid && row.pid !== process.pid && !row.stat.startsWith("Z"),
  );
  // The pass's own process has ended, and this host kept no start time of it
  // that would tell it from a stranger that got its pid.
  if (group.some((row) => row.pid === pgid))
    return {
      unknown: `pid ${pgid}: it cannot be told whether the pass's own process holds it`,
    };
  return { tasks: group.map(taskOf) };
}

function taskOf(row: ProcessRow): PendingTask {
  return {
    pid: row.pid,
    command: programOf(row.args),
    pgrp: row.pgid,
    start: row.start,
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** How long the driver waits for the tasks to be gone after its SIGKILL. */
const KILL_WITNESS_MS = 10_000;
const POLL_MS = 100;
const INSPECT_RETRY_MS = 500;

/** Give an unreadable process time to exit or answer before giving up. */
async function retryUnknown(
  pass: PendingPass,
  scan: PendingScan,
): Promise<PendingScan> {
  if (process.platform !== "linux") return scan;
  const until = currentMs() + INSPECT_RETRY_MS;
  let latest = scan;
  while ("unknown" in latest && currentMs() < until) {
    await sleep(Math.min(POLL_MS, until - currentMs()));
    latest = await scanPendingTasks(pass);
  }
  return latest;
}

export async function pendingTasks(pass: PendingPass): Promise<PendingScan> {
  return retryUnknown(pass, await scanPendingTasks(pass));
}

/**
 * Scan until none is left or `waitMs` passes: the tasks still running at the
 * end, or why a scan could not look.
 */
export async function waitForTasks(
  pass: PendingPass,
  waitMs: number,
): Promise<PendingScan> {
  const until = currentMs() + waitMs;
  for (;;) {
    const scan = await scanPendingTasks(pass);
    if ("tasks" in scan && scan.tasks.length === 0) return scan;
    // A new unreadable entry on the grace period's last scan gets the same
    // inspection window as one on a scan before signalling.
    if (currentMs() >= until) return retryUnknown(pass, scan);
    await sleep(Math.min(POLL_MS, until - currentMs()));
  }
}

/**
 * The tasks of `found` still the processes the scan saw: the same pid with
 * the same creation identity. A pid whose identity cannot be compared is not
 * signalled, since it may have been reused.
 */
async function stillSame(found: PendingTask[]): Promise<PendingTask[]> {
  const rows = await rowsOf();
  return found.filter((task) => {
    if (task.start === "") return false;
    if (rows === "proc") {
      const text = procFile(`${procRoot()}/${task.pid}`, "stat");
      const stat = text === null ? null : statOf(text);
      return stat !== null && stat.start === task.start && stat.state !== "Z";
    }
    return (
      rows?.some((row) => row.pid === task.pid && row.start === task.start) ??
      false
    );
  });
}

/** Which source identities are re-read from: `/proc` where it lists. */
async function rowsOf(): Promise<
  "proc" | Awaited<ReturnType<typeof processTable>>
> {
  try {
    readdirSync(procRoot());
    return "proc";
  } catch (err) {
    swallow(err, "/proc cannot be listed; re-reading identities from ps");
    return await processTable();
  }
}

/** Send `sig` to `pid`; the reason when it was refused, `null` when sent or gone. */
function signalOf(pid: number, sig: NodeJS.Signals): string | null {
  try {
    process.kill(pid, sig);
    return null;
  } catch (err) {
    const code = errnoCode(err);
    return code === "ESRCH"
      ? null
      : `${sig} to ${pid} was refused (${code ?? String(err)})`;
  }
}

/**
 * Stop what the pass left running: SIGTERM, then SIGKILL after the driver's
 * usual grace, each to every process found carrying the token or in the
 * group at that moment, and to the group itself. `null` once a scan finds
 * none left; otherwise why they could not be witnessed gone, which the caller
 * treats as still running. On Windows nothing is ended, only looked for
 * (`pass-windows-tasks.ts`).
 */
export async function stopPendingTasks(
  pass: PendingPass,
): Promise<string | { unknown: string } | null> {
  if (process.platform === "win32") {
    const scan = await scanPendingTasks(pass);
    if ("unknown" in scan) return scan;
    return scan.tasks.length === 0
      ? null
      : "the driver ends no process on Windows; end them there";
  }
  const refused: string[] = [];
  for (const [sig, waitMs] of STOP_STEPS) {
    const left = await signalAndWait(pass, sig, waitMs, refused);
    if (left !== RUNNING) return left;
  }
  return refused.length > 0
    ? refused.join("; ")
    : "they outlived SIGKILL and the wait after it";
}

/** The signals a stop sends, each with how long it waits after it. */
const STOP_STEPS = [
  ["SIGTERM", KILL_ESCALATE_MS],
  ["SIGKILL", KILL_WITNESS_MS],
] as const;

/** `signalAndWait`'s answer while a task still runs. */
const RUNNING = Symbol("running");

/**
 * Send `sig` to the group and to every task a scan finds, adding any refusal
 * to `refused`, then wait `waitMs` for them to go: `null` when none is left,
 * `RUNNING` when one is, or why a scan could not look.
 */
async function signalAndWait(
  pass: PendingPass,
  sig: NodeJS.Signals,
  waitMs: number,
  refused: string[],
): Promise<{ unknown: string } | null | typeof RUNNING> {
  const { pgid } = pass;
  const found = await pendingTasks(pass);
  if ("unknown" in found) return found;
  if (found.tasks.length === 0) return null;
  // Only a process still the one the scan saw is signalled, and the group
  // only while one of its members is: a reused id belongs to someone else.
  const same = await stillSame(found.tasks);
  // The group itself first: it reaches a member started since the scan.
  if (pgid !== undefined && same.some((task) => task.pgrp === pgid))
    signalOf(-pgid, sig);
  for (const task of same) {
    const why = signalOf(task.pid, sig);
    if (why !== null) refused.push(why);
  }
  const left = await waitForTasks(pass, waitMs);
  if ("unknown" in left) return left;
  return left.tasks.length === 0 ? null : RUNNING;
}

/** The tasks as lines for the driver log and the pass notice. */
export function describeTasks(tasks: PendingTask[]): string[] {
  return tasks.map(
    (task) =>
      `  pid ${task.pid}: ${task.command === "" ? "(command unreadable)" : task.command}`,
  );
}
