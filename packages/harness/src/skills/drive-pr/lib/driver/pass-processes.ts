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
  realUidOf,
  rootedOutsidePass,
  statOf,
} from "./pass-ancestry.ts";
import * as cg from "./pass-cgroup.ts";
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
  ownedCgroup?: cg.OwnedCgroup;
  syncOwnedCgroup?: () => void;
  limitSec?: number;
  uptimeSec?: number;
}

/**
 * The processes a scan found, or why it could not look. A scan that found
 * some processes but could not inspect others says so in `unknown` too: a
 * process it could not inspect may still be running.
 */
export type PendingScan =
  | { tasks: PendingTask[] }
  | { unknown: string; uninspectable?: true };
const un = (unknown: string): PendingScan => ({ unknown, uninspectable: true });
const onlyUnk = (k: string, n: number) => k === "unknown" && n === 1;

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
  /** `byGroup`: only the number of its process group speaks for it. */
  | { kind: "yes"; pgrp: number; start: string; byGroup: boolean };

/** Whether the entry at `dir` belongs to the user the driver runs as. */
function ownedByUs(dir: string): boolean {
  if (typeof process.getuid !== "function") return true;
  // Linux gives non-dumpable processes root-owned proc entries even when
  // their real user is unchanged. Read that user from status when available.
  const realUid = realUidOf(dir);
  if (realUid !== undefined) return realUid === process.getuid();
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
  owned: cg.OwnedCgroupScan;
}

/**
 * Whether the live process at `dir` carries the pass's token in its
 * environment or is in the pass's process group. An unreadable process of
 * this user could carry the token if it started at or after the pass.
 */
function carries(
  dir: string,
  stat: ReturnType<typeof candidateStat>,
  look: Look,
): Carried {
  const { entry, pgid } = look;
  if (stat === null) return { kind: "no" };
  if (typeof stat === "string")
    return ownedByUs(dir) ? { kind: "unknown", reason: stat } : { kind: "no" };
  if (stat.state === "Z") return { kind: "no" };
  const yes = { kind: "yes", pgrp: stat.pgrp, start: stat.start } as const;
  const environ = entry === null ? null : environOf(dir);
  if (typeof environ === "string" && environ.split("\0").includes(entry ?? ""))
    return { ...yes, byGroup: false };
  if (pgid !== undefined && stat.pgrp === pgid)
    return { ...yes, byGroup: true };
  if (entry === null) return { kind: "no" };
  return environ === null || typeof environ === "string"
    ? { kind: "no" }
    : unreadable(dir, stat, look, environ.code);
}

/** What an environment that cannot be read leaves open about its process. */
function unreadable(
  dir: string,
  stat: NonNullable<ReturnType<typeof statOf>>,
  { pass, entry, cgroup, owned }: Look,
  code: string,
): Carried {
  if (!ownedByUs(dir) || !couldDescend(stat.start, pass.start))
    return { kind: "no" };
  if (cg.clearedByOwnedCgroup(dir, stat, owned)) return { kind: "no" };
  const ruledOut =
    entry !== null &&
    pass.start !== undefined &&
    pass.ancestors !== undefined &&
    rootedOutsidePass(procRoot(), dir, stat, {
      start: pass.start,
      ancestors: pass.ancestors,
      entry,
      // The number it had, also once the group is empty.
      pgid: pass.pgid,
      cgroup,
    });
  return ruledOut
    ? { kind: "no" }
    : { kind: "unknown", reason: `environ read failed (${code})` };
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

/** Whether no process is in group `pgid`, with every one of them readable. */
function sawEmptied(
  pgid: number | undefined,
  stats: readonly ReturnType<typeof candidateStat>[],
): boolean {
  return (
    pgid !== undefined &&
    !stats.some((stat) => typeof stat === "string" || stat?.pgrp === pgid)
  );
}

/**
 * Adds the processes that only their group's number speaks for (`byGroup`) to
 * the pass's `tasks` when a live member shows that the group is the pass's:
 * one that carries the token, or the pass's own process, by its start: a
 * stranger may have got its pid since `ownGroup` looked. Otherwise the group
 * may have emptied before the first look, and its number may have gone to a
 * stranger's: they are left uninspected.
 */
function judgeGroup(
  pass: PendingPass,
  byGroup: readonly PendingTask[],
  { tasks, uninspected }: { tasks: PendingTask[]; uninspected: string[] },
): void {
  const shown =
    byGroup.some(
      (task) =>
        task.pid === pass.pgid &&
        pass.start !== undefined &&
        comparableTicks(task.start) === pass.start,
    ) || tasks.some((task) => task.pgrp === pass.pgid);
  if (shown) tasks.push(...byGroup);
  else
    for (const { pid, command } of byGroup)
      uninspected.push(
        `pid ${pid} (${command || "program unreadable"}): only the number of its process group speaks for the pass`,
      );
}

/** What to look for, and why the pass's process group cannot be judged. */
function lookFor(pass: PendingPass): { look: Look; uninspected: string[] } {
  pass.syncOwnedCgroup?.();
  const { cgroupNamespace: ns, token } = pass;
  const curNs = currentCgroupNamespace();
  const owned = cg.inspectOwnedCgroup(pass.ownedCgroup, ns, curNs);
  const group = ownGroup(pass);
  const unknown = "unknown" in group;
  const uninspected = unknown ? [group.unknown] : [];
  if (owned.kind === "unknown") uninspected.push(owned.reason);
  return {
    look: {
      pass,
      entry: token === "" ? null : `${PASS_TOKEN_VARIABLE}=${token}`,
      pgid: unknown ? undefined : group.pgid,
      cgroup: ns !== undefined && ns === curNs ? pass.cgroup : undefined,
      owned,
    },
    uninspected,
  };
}

type CStat = ReturnType<typeof candidateStat>;
const inScope = (p: number, d: string, l: boolean, o: cg.OwnedCgroupScan) =>
  "pids" in o &&
  (o.pids.has(p) || (l && cg.inCgroupSubtree(cgroupOf(d) ?? "", o.path)));
function judgePid(pid: number, dir: string, st: CStat, look: Look): Carried {
  const { owned: ow, pass } = look;
  const unk = (reason: string): Carried => ({ kind: "unknown", reason });
  const obj = st && typeof st !== "string" && st.state !== "Z" ? st : null;
  const inCg = inScope(pid, dir, obj !== null, ow);
  const left = ow.kind === "ok" && obj && !inCg && pid === pass.pgid;
  if (left && comparableTicks(obj.start) === pass.start)
    return unk(`pass left its recorded cgroup ${ow.path}`);
  const f = carries(dir, st, look);
  if (f.kind === "yes") return { ...f, byGroup: f.byGroup && !inCg };
  if (!inCg || (!obj && typeof st !== "string" && st !== null)) return f;
  const why = "running in pass cgroup without pass token or process group";
  return unk(typeof st === "string" ? st : why);
}
/**
 * The live processes carrying the pass's token in their environment or in its
 * process group, read from `/proc`, with the reasons a process of this user
 * could not be inspected; `null` when `/proc` cannot be listed.
 */
function pendingTasksLinux(pass: PendingPass) {
  let entries: string[];
  try {
    entries = readdirSync(procRoot());
  } catch (err) {
    swallow(err, "the process list could not be read from /proc");
    return null;
  }
  const tasks: PendingTask[] = [];
  const byGroup: PendingTask[] = [];
  const { look, uninspected } = lookFor(pass);
  const pids = new Set<number>("pids" in look.owned ? look.owned.pids : []);
  for (const n of entries.filter((x) => /^\d+$/.test(x))) pids.add(Number(n));
  const stats: ReturnType<typeof candidateStat>[] = [];
  for (const pid of pids) {
    if (pid === process.pid) continue;
    const dir = `${procRoot()}/${pid}`;
    const stat = candidateStat(dir);
    stats.push(stat);
    const found = judgePid(pid, dir, stat, look);
    if (found.kind === "yes")
      (found.byGroup ? byGroup : tasks).push({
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
  if (sawEmptied(look.pgid, stats)) emptiedGroups.add(pass);
  judgeGroup(pass, byGroup, { tasks, uninspected });
  const only = onlyUnk(look.owned.kind, tasks.length + uninspected.length);
  return { tasks, uninspected, only };
}

/**
 * The live processes a pass left running: by token and process group where
 * `/proc` answers, and by the process tree followed while the pass ran on
 * Windows. Another POSIX host can only tell that the process group is empty.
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
          ...(viaProc.only ? { uninspectable: true as const } : {}),
        }
      : { tasks: viaProc.tasks };
  if (process.platform === "linux" && pass.token !== "")
    return un("/proc cannot be listed to check for detached pass processes");
  if (pgid === undefined) return un("the pass had no process group to check");
  return groupTasks(pgid, await processTable());
}

/**
 * What `ps` tells of process group `pgid`, where no `/proc` shows more. It can
 * show that the group is empty, never that a member is the pass's: the group
 * may have emptied, and its number gone to a stranger's, before this look.
 */
function groupTasks(pgid: number, rows: ProcessRow[] | null): PendingScan {
  if (rows === null) return un("the process listing (ps) failed");
  const group = rows.filter(
    (row) =>
      row.pgid === pgid && row.pid !== process.pid && !row.stat.startsWith("Z"),
  );
  if (group.length === 0) return { tasks: [] };
  const named = group.map(
    (row) => `pid ${row.pid} (${programOf(row.args) || "program unreadable"})`,
  );
  return {
    unknown: `only the number of its process group speaks for the pass: ${named.join(", ")}`,
  };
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

/** Live non-zombie Linux processes carrying `token`, or why `/proc` could not be read. */
export function visibleTokenTasks(token: string): PendingScan {
  if (process.platform !== "linux" || token === "") return { tasks: [] };
  let entries: string[];
  try {
    entries = readdirSync(procRoot());
  } catch (err) {
    swallow(err, "the process list could not be read from /proc");
    return un("/proc cannot be listed to check for detached pass processes");
  }
  const entry = `${PASS_TOKEN_VARIABLE}=${token}`;
  const tasks: PendingTask[] = [];
  for (const n of entries) {
    if (!/^\d+$/.test(n)) continue;
    const pid = Number(n);
    if (pid === process.pid) continue;
    const dir = `${procRoot()}/${pid}`;
    const st = candidateStat(dir);
    if (!st || typeof st === "string" || st.state === "Z") continue;
    const env = environOf(dir);
    if (typeof env === "string" && env.split("\0").includes(entry))
      tasks.push({
        pid,
        command: procCommand(dir),
        pgrp: st.pgrp,
        start: st.start,
      });
  }
  return { tasks };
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
function stillSame(found: PendingTask[]): PendingTask[] {
  return found.filter((task) => {
    if (task.start === "") return false;
    const text = procFile(`${procRoot()}/${task.pid}`, "stat");
    const stat = text === null ? null : statOf(text);
    return stat !== null && stat.start === task.start && stat.state !== "Z";
  });
}

/** Send `sig` to `pid`; the reason when it was refused, `null` when sent or gone. */
function signalOf(pid: number, sig: NodeJS.Signals): string | null {
  // 0 and -1 address the driver's own group and every process of the user.
  if (!Number.isSafeInteger(pid) || Math.abs(pid) <= 1)
    return `${sig} to ${pid} was withheld: no process of a pass has that number`;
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
  const same = stillSame(found.tasks);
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
