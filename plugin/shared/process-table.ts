/** One bounded, platform-native snapshot for identity and descendant checks. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { swallow } from "./errors.ts";
import { parseMs } from "./time.ts";
import { fixtureObserver } from "./fixture-observer.ts";

export interface ProcessRow {
  pid: number;
  ppid: number;
  /**
   * Windows: the recorded creator PID that a younger process holds now, where
   * `ppid` is 0 because that process is not the parent.
   */
  reusedPpid?: number;
  /** Process groups are POSIX-only; Windows rows carry zero. */
  pgid: number;
  /** Opaque creation identity; empty means inaccessible and cannot authorize killing. */
  start: string;
  /** Windows has no POSIX zombies and uses R for an extant process. */
  stat: string;
  args: string;
}

const LSTART_TEXT =
  /^\w{3} (\w{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const LINUX_START_SUFFIX = / \[linux-start:\d+\]$/;
const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";

/** Whether `start` carries Linux's `/proc/<pid>/stat` creation tick. */
export function hasLinuxStartTick(start: string): boolean {
  return LINUX_START_SUFFIX.test(start);
}

/** Whether `start` is only `ps`'s one-second `lstart` text without a finer tick. */
export function isCoarsePosixStart(start: string): boolean {
  return LSTART_TEXT.test(start.trim());
}

/**
 * A row's `start` in milliseconds since the epoch: `ps`'s
 * `Www Mon DD HH:MM:SS YYYY`, a wall clock read in `timeZone` (by default the
 * machine's, which `ps` wrote it in), or Windows's ISO time as it is; `NaN`
 * for any other text.
 */
export function processStartMs(
  text: string,
  timeZone: string = Temporal.Now.timeZoneId(),
): number {
  const m = LSTART_TEXT.exec(text.trim());
  if (m === null) return parseMs(text);
  const month = MONTHS.indexOf(m[1] ?? "") / 3 + 1;
  if (!Number.isInteger(month) || month < 1) return Number.NaN;
  const [day, hour, minute, second, year] = [m[2], m[3], m[4], m[5], m[6]].map(
    Number,
  ) as [number, number, number, number, number];
  try {
    return Temporal.ZonedDateTime.from(
      { year, month, day, hour, minute, second, timeZone },
      { overflow: "reject" },
    ).epochMilliseconds;
  } catch (error) {
    if (error instanceof RangeError) return Number.NaN;
    throw error;
  }
}

export function parsePosixProcessTable(output: string): ProcessRow[] | null {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const m =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(\S+)(?:\s+(.*))?$/.exec(
        line,
      );
    if (m === null) return null;
    const pid = Number(m[1]);
    if (pid === 0) continue;
    rows.push({
      pid,
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      start: (m[4] as string).replace(/\s+/g, " "),
      stat: m[5] as string,
      args: m[6] ?? "",
    });
  }
  return rows.length ? rows : null;
}

/**
 * Linux's ps lstart is only precise to one second. A caller that holds a
 * process tree can opt into /proc's start tick, so a PID reused within that
 * second is not adopted. Ordinary process identities retain ps's portable
 * form for compatibility with persisted locks.
 */
export function preciseLinuxIdentity(
  row: ProcessRow,
  readProc: (path: string) => string = (path) => readFileSync(path, "utf8"),
): ProcessRow {
  if (process.platform !== "linux") return row;
  try {
    const stat = readProc(`/proc/${row.pid}/stat`);
    const close = stat.lastIndexOf(")");
    if (close < 0) return row;
    const fields = stat
      .slice(close + 2)
      .trim()
      .split(/\s+/);
    // Fields after comm begin at state (field 3). Bind the tick to this ps
    // row's stable ancestry before retaining it: a pid can be reused between
    // the two reads. State is intentionally excluded because it can change
    // while one process remains live.
    const [, ppid, pgrp] = fields;
    if (Number(ppid) !== row.ppid || Number(pgrp) !== row.pgid)
      return { ...row, start: "" };
    // starttime is field 22.
    const ticks = fields[19];
    if (ticks && /^\d+$/.test(ticks))
      return { ...row, start: `${row.start} [linux-start:${ticks}]` };
  } catch {
    // A process can exit between ps and /proc. Keep the portable identity;
    // callers preserve a precision-only change as uncertain.
  }
  return row;
}

function childrenByParent(rows: readonly ProcessRow[]): Map<number, number[]> {
  const byPpid = new Map<number, number[]>();
  for (const row of rows) {
    let children = byPpid.get(row.ppid);
    if (children === undefined) {
      children = [];
      byPpid.set(row.ppid, children);
    }
    children.push(row.pid);
  }
  return byPpid;
}

function reachablePids(
  rows: readonly ProcessRow[],
  seedPids: Iterable<number>,
): Set<number> {
  const byPpid = childrenByParent(rows);
  const reachable = new Set<number>(seedPids);
  const queue = [...reachable];
  for (let i = 0; i < queue.length; i++) {
    for (const child of byPpid.get(queue[i] as number) ?? []) {
      if (!reachable.has(child)) {
        reachable.add(child);
        queue.push(child);
      }
    }
  }
  return reachable;
}

/**
 * Enrich only `seedPids` and their descendants in `rows` with `/proc` start
 * ticks on Linux, avoiding a host-wide `/proc/<pid>/stat` read on every poll.
 */
export function preciseLinuxSubtree(
  rows: ProcessRow[],
  seedPids: Iterable<number>,
  readProc: (path: string) => string = (path) => readFileSync(path, "utf8"),
): ProcessRow[] {
  if (process.platform !== "linux") return rows;
  const reachable = reachablePids(rows, seedPids);
  if (reachable.size === 0) return rows;
  return rows.map((row) =>
    reachable.has(row.pid) ? preciseLinuxIdentity(row, readProc) : row,
  );
}

/** Decode one CIM row; inaccessible properties retain an explicit unknown identity. */
function windowsProcessRow(item: unknown): ProcessRow | null {
  if (item === null || typeof item !== "object") return null;
  const r = item as Record<string, unknown>;
  if (
    !Number.isSafeInteger(r.ProcessId) ||
    Number(r.ProcessId) < 0 ||
    !Number.isSafeInteger(r.ParentProcessId) ||
    Number(r.ParentProcessId) < 0 ||
    !(typeof r.CreationDate === "string" || r.CreationDate === null) ||
    !(typeof r.CommandLine === "string" || r.CommandLine === null)
  )
    return null;
  return {
    pid: Number(r.ProcessId),
    ppid: Number(r.ParentProcessId),
    pgid: 0,
    start: r.CreationDate ?? "",
    stat: "R",
    args: r.CommandLine ?? "",
  };
}

/** Drop historical parent links whose pid now belongs to a younger process. */
function normalizeWindowsParents(rows: ProcessRow[]): void {
  // Native dates are UTC with fixed seven-digit precision, so string order
  // also preserves sub-millisecond creation ordering. Unknown dates stay
  // linked: callers must withhold a witness for reachable unknown identities.
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  for (const row of rows) {
    const parent = byPid.get(row.ppid);
    if (row.start && parent?.start && row.start < parent.start) {
      row.reusedPpid = row.ppid;
      row.ppid = 0;
    }
  }
}

export function parseWindowsProcessTable(output: string): ProcessRow[] | null {
  try {
    const parsed: unknown = JSON.parse(output.replace(/^\uFEFF/, ""));
    const source = Array.isArray(parsed) ? parsed : [parsed];
    if (source.length === 0) return null;
    const rows: ProcessRow[] = [];
    for (const item of source) {
      const row = windowsProcessRow(item);
      if (row === null) return null;
      if (row.pid !== 0) rows.push(row);
    }
    if (rows.length === 0) return null;
    normalizeWindowsParents(rows);
    return rows;
  } catch (err) {
    swallow(err, "invalid native process snapshot; identity remains unknown");
    return null;
  }
}

// Format CreationDate explicitly: ConvertTo-Json otherwise rewrites DateTime as
// a locale/runtime-dependent wrapper and loses the creation identity's precision.
const WINDOWS_SNAPSHOT =
  "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, @{Name='CreationDate';Expression={if ($null -ne $_.CreationDate) {$_.CreationDate.ToUniversalTime().ToString('o')} else {$null}}}, CommandLine) | ConvertTo-Json -Compress";

const POSIX_PS_PATHS = ["/bin/ps", "/usr/bin/ps"] as const;
const POSIX_SYSTEM_PATH = "/usr/bin:/bin";

function posixPsPath(): string | null {
  for (const candidate of POSIX_PS_PATHS) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * A synchronous POSIX snapshot for a cancellation path that must complete
 * before the signal listeners registered after it can exit the process.
 * Invokes `ps` from a fixed system path and kills a stuck probe with SIGKILL
 * so it cannot outlive its timeout. An unavailable, failed or malformed probe
 * is unknown, never an empty tree.
 */
export function processTableSync(
  timeoutSec = 1,
  probePath?: string,
): ProcessRow[] | null {
  if (process.platform === "win32") return null;
  const ps = probePath ?? posixPsPath();
  if (ps === null || !ps.startsWith("/")) return null;
  const result = spawnSync(
    ps,
    ["-A", "-o", "pid=,ppid=,pgid=,lstart=,stat=,args="],
    {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", PATH: POSIX_SYSTEM_PATH },
      timeout: timeoutSec * 1000,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0 || typeof result.stdout !== "string")
    return null;
  const rows = parsePosixProcessTable(result.stdout);
  return rows?.filter((row) => row.pid !== result.pid) ?? null;
}

/** Unavailable or malformed enumeration is unknown, never an empty tree. */
export async function processTable(
  timeoutSec = 5,
  timeZone?: string,
  preciseLinux = false,
): Promise<ProcessRow[] | null> {
  const windows = process.platform === "win32";
  const argv = windows
    ? [
        "powershell.exe",
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS_SNAPSHOT,
      ]
    : ["ps", "-A", "-o", "pid=,ppid=,pgid=,lstart=,stat=,args="];
  // This primitive must not use shared/proc.run: its timeout cancellation reads
  // this very process table to end a Windows child tree. Its direct, bounded
  // native probe has no descendants and cannot recursively enumerate itself.
  return new Promise((resolve) => {
    const child = fixtureObserver(() =>
      spawn(argv[0] as string, argv.slice(1), {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          LC_ALL: "C",
          ...(!windows && timeZone !== undefined ? { TZ: timeZone } : {}),
        },
        windowsHide: true,
      }),
    );
    let output = "";
    let stderrTail = "";
    let done = false;
    const finish = (rows: ProcessRow[] | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (rows === null && stderrTail)
        swallow(
          new Error("native process probe failed", { cause: stderrTail }),
          "native process enumeration unavailable",
        );
      // The completed native query is an observer, not owned workload. Its
      // OS child handle identifies this exact probe without command-line guesses.
      // Its children (on Windows, the console host of the hidden console) are
      // the probe's too, and would otherwise list as orphans of an unseen parent.
      resolve(
        rows?.filter(
          (row) => row.pid !== child.pid && row.ppid !== child.pid,
        ) ?? null,
      );
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* Already gone. */
      }
      finish(null);
    }, timeoutSec * 1000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output) > 16 * 1024 * 1024) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* Already gone. */
        }
        finish(null);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
    });
    child.on("error", (err) => {
      swallow(err, "native process probe could not start");
      finish(null);
    });
    child.on("close", (code) =>
      finish(
        code === 0
          ? windows
            ? parseWindowsProcessTable(output)
            : (() => {
                const parsed = parsePosixProcessTable(output);
                if (!preciseLinux || parsed === null) return parsed;
                return parsed.map((row) => preciseLinuxIdentity(row));
              })()
          : null,
      ),
    );
  });
}
