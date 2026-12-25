/**
 * One process identity and one lease for every component of the plugin.
 *
 * A component that records "this process holds it" writes a
 * `ProcessIdentity`, and one that later asks "is that holder still running?"
 * judges it here. The dispatcher's launch records, the drive's lock claims,
 * gc's admission tokens, the resource lock and the Orca card lock therefore
 * answer that question by the same rules.
 *
 * An identity names the machine twice: by its host id, which survives a
 * rename and a restart, and by its host name, which a person reads and which
 * decides only when either side has no host id (a record written before host
 * ids). Beside them it holds the kernel's boot id, the pid, and the process's
 * start time as the process table reports it, compared as text and nothing
 * else, so the holder and the judge read it with the same probe. On Linux and
 * macOS `ps` prints it in local time, so a holder and a judge given different
 * time zones (`TZ`) read one start differently: two start times that differ
 * by whole quarter hours within a day are taken for that, and judged unknown
 * rather than a reused pid.
 *
 * A recorded identity, judged from this machine:
 *
 * | Recorded | Verdict |
 * | --- | --- |
 * | on another host | unknown (`foreign`): its process table is not this one |
 * | on this host, before its last restart | dead |
 * | on this host and boot, the process table unreadable | unknown (`unreadable`) |
 * | no process has its pid, or that pid's process started at another time, or has exited | dead |
 * | its pid's process started at the recorded time | alive |
 *
 * One process table per host id and boot is assumed: two environments that
 * share both but not a process table (containers given one machine id and
 * one state directory) are not told apart.
 *
 * Windows keeps the behaviour its platform helpers have
 * ([ADR-0008](../../docs/adr/ADR-0008-windows-cancellation-uses-captured-process-identities.md)):
 * it has no boot id, and a lock's quick check (`isAliveSync`) does not read a
 * process's creation time there, since that costs a PowerShell start; a pid
 * that answers keeps its lock, as it always has.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { errnoCode, swallow } from "./errors.ts";
import { fixtureObserver } from "./fixture-observer.ts";
import { isRecord } from "./guards.ts";
import { failed, ok, type Outcome } from "./outcome.ts";
import {
  parsePosixProcessTable,
  parseWindowsProcessTable,
  type ProcessRow,
  processStartMs,
} from "./process-table.ts";
import { currentMs, isoFromMs, isoOf, parseMs } from "./time.ts";

/**
 * The mutex expiry, in minutes: how long a lock that guards one
 * read-modify-write of a shared record may stand before a contender breaks
 * it. Short: the work it guards takes seconds, so a holder this late has died
 * or hung. The drive's store mutex breaks a lock after this long by default
 * (`DRIVE_PR_LOCK_STALE_MIN`, read in its `lib/state/lock.ts`).
 */
export const MUTEX_EXPIRY_MIN = 10;

/**
 * The session lease, in minutes: how long a session may go without renewing
 * what it holds before its holding counts as abandoned. Long, because a
 * session renews on its own work, and an agent may think, run gates or wait
 * on a test machine for a long time between two renewals; giving up too
 * early costs two drivers at once, too late a refusal a person clears in one
 * command. The drive's driver locks expire a live pid's claim after this long
 * by default (`DRIVE_PR_LOCK_HEARTBEAT_MIN`, in its `lib/claim.ts`), and its
 * leases are stale after this long by default (`DRIVE_PR_LEASE_STALE_MIN`,
 * read in its `lib/state/lease-model.ts`).
 */
export const SESSION_LEASE_MIN = 360;

/**
 * The ledger window, in minutes: how long a live driver may record no
 * progress before it reads as wedged, and how long the heartbeat of a driver
 * that declares no beat (a release that writes its ledger only between waits,
 * or a driver that kept its locks as it ended) may go unrenewed before a
 * driver in another clone may take the drive over. It is twice the longest
 * honest round (a pass's deadline and the gate poll before it), so a slow
 * round is never mistaken for a stall. `stallThresholdMs` in the drive's
 * `lib/doctor.ts` is the window itself, with its override
 * (`DRIVE_PR_STALL_MIN`) and the derivation in full.
 */
export const LEDGER_WINDOW_MIN = 240;

/**
 * The ledger beat, in seconds: how often a running driver renews its ledger's
 * heartbeat, on a timer of its own that runs through every wait of the drive.
 */
export const LEDGER_BEAT_SECONDS = 180;

/**
 * How many beats a ledger that declares its beat may miss before its driver
 * counts as dead and a takeover is admitted: two failed writes are survived,
 * a third is not waited for.
 */
export const LEDGER_TAKEOVER_BEATS = 3;

/** A process, recorded so another process can later judge whether it still runs. */
export interface ProcessIdentity {
  /** The machine's stable id (`thisHost`); empty in a record written before host ids. */
  hostId: string;
  /** The host name when it was recorded: for a person, and the comparison when either side has no host id. */
  host: string;
  /** The kernel's boot id; empty where the platform has none. */
  bootId: string;
  pid: number;
  /** POSIX process group, when a run records it for its process owner. */
  pgid?: number;
  /** The start time the process table reports; empty when it could not be read. */
  start: string;
}

/** Where a process runs: the host part of an identity. */
export interface HostIdentity {
  hostId: string;
  host: string;
  bootId: string;
}

/** The host part a comparison needs; a missing or empty host id means the record predates host ids. */
export interface HostSide {
  host: string;
  hostId?: string | undefined;
}

/** A judgement that could be made: the process runs, or it has ended. */
export interface Verdict {
  state: "alive" | "dead";
  reason: string;
}

/**
 * Why no judgement could be made: the process is on another host
 * (`foreign`), the process table cannot be read (`unreadable`), or the record
 * lacks the start time that would tell a reused pid apart (`unverifiable`).
 */
export type UnknownCode = "foreign" | "unreadable" | "unverifiable";

export type Liveness = Outcome<Verdict, UnknownCode>;

let cachedHost: { hostId: string; bootId: string } | undefined;

/** This machine's identity: its stable host id and boot id, read once per process, and its current name. */
export function thisHost(): HostIdentity {
  cachedHost ??= { hostId: readHostId(), bootId: readBootId() };
  return { ...cachedHost, host: hostname() };
}

/** This boot's id: Linux's `boot_id`; elsewhere empty, and the start time alone tells a reused pid apart. */
export function bootId(): string {
  return thisHost().bootId;
}

function readBootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch (error) {
    swallow(error, "no boot id on this platform");
    return "";
  }
}

/**
 * The host id: the system's machine id where it has one (Linux's
 * `/etc/machine-id`, macOS's hardware UUID), else a random id created once in
 * the user's state directory. The raw machine id is hashed, as its
 * documentation asks of an application that records it; empty when none can
 * be read or created, and the host name then decides.
 */
function readHostId(): string {
  const raw =
    (process.platform === "linux" ? machineId() : "") ||
    (process.platform === "darwin" ? platformUuid() : "") ||
    userHostId();
  return raw === ""
    ? ""
    : createHash("sha256")
        .update(`jig host id\0${raw}`)
        .digest("hex")
        .slice(0, 32);
}

function machineId(): string {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const text = readFileSync(file, "utf8").trim();
      if (/^[0-9a-f]{32}$/i.test(text)) return text;
    } catch (error) {
      swallow(error, `no machine id in ${file}`);
    }
  }
  return "";
}

function platformUuid(): string {
  try {
    const result = fixtureObserver(() =>
      Bun.spawnSync(
        ["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"],
        { stdout: "pipe", stderr: "pipe", timeout: 5000 },
      ),
    );
    const found = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(
      result.stdout.toString(),
    );
    return result.exitCode === 0 ? (found?.[1] ?? "") : "";
  } catch (error) {
    swallow(error, "no hardware UUID; the user's host id file decides");
    return "";
  }
}

const HOST_ID_TEXT = /^[0-9a-f-]{32,36}$/;

/**
 * The file that keeps the host id when the system has no machine id. It stays
 * under the home whatever `JIG_STATE_DIR` names: every process on the machine,
 * a test's or not, must read the same id, or a collector cannot prove another
 * process's holders local.
 */
export function hostIdFile(): string {
  return join(homedir(), ".local", "state", "jig", "host-id");
}

/** The id in `~/.local/state/jig/host-id`, created once, published whole so concurrent first readers agree. */
function userHostId(): string {
  const file = hostIdFile();
  const read = (): string => {
    try {
      const text = readFileSync(file, "utf8").trim();
      return HOST_ID_TEXT.test(text) ? text : "";
    } catch (error) {
      swallow(error, "no host id file yet");
      return "";
    }
  };
  const existing = read();
  if (existing !== "") return existing;
  const staged = `${file}.${process.pid}.${randomUUID()}`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(staged, `${randomUUID()}\n`, { flag: "wx", mode: 0o600 });
    linkSync(staged, file);
  } catch (error) {
    if (errnoCode(error) !== "EEXIST")
      swallow(error, "no host id file could be created; host names decide");
  } finally {
    try {
      rmSync(staged, { force: true });
    } catch (error) {
      swallow(error, "the staged host id is left behind; host names decide");
    }
  }
  return read();
}

/**
 * The identity of process `pid` (this process by default), read from the
 * process table; a failure when the table cannot be read or has no such
 * process.
 */
export async function captureIdentity(
  pid = process.pid,
  includeGroup = false,
): Promise<Outcome<ProcessIdentity, "unreadable" | "absent">> {
  if (!Number.isSafeInteger(pid) || pid < 1)
    return failed("absent", `no process has pid ${pid} now`);
  const row = await processRowAsync(pid);
  if (row === null)
    return failed("unreadable", "the process table cannot be read");
  if (row === "absent")
    return failed("absent", `no process has pid ${pid} now`);
  if (row.start === "")
    return failed("unreadable", `the start time of pid ${pid} cannot be read`);
  return ok({
    ...identityOf(row, thisHost()),
    ...(includeGroup && row.pgid > 0 ? { pgid: row.pgid } : {}),
  });
}

let own: ProcessIdentity | undefined;
let ownReadDue = 0;
/** The encoded forms `ownIdentity` gave out: an unsettled one and the settled one at most. */
const ownGiven = new Set<string>();

/**
 * This process's identity for a lock or a token. While its start time is
 * empty (the record stays usable, its reused pid untold), it is read again a
 * second after a failed read, or after ten times what a slow read took. Once
 * it settles it is kept, with the host name: the identity changes at most
 * once, and `isOwnIdentity` knows both forms. Each Worker isolate settles its
 * own; a judge finds neither form dead while the process runs.
 */
export function ownIdentity(): ProcessIdentity {
  if (
    own === undefined ||
    (own.start === "" && performance.now() >= ownReadDue)
  ) {
    const began = performance.now();
    const row = processRow(process.pid);
    const took = performance.now() - began;
    ownReadDue = began + took + (took < 1000 ? 1000 : took * 10);
    const start = row === null || row === "absent" ? "" : row.start;
    if (own === undefined || start !== "")
      own = {
        ...thisHost(),
        host: own?.host ?? hostname(),
        pid: process.pid,
        start,
      };
  }
  ownGiven.add(encodeIdentity(own));
  return { ...own };
}

/** Whether an encoded identity is one `ownIdentity` gave out in this isolate. */
export function isOwnIdentity(encoded: string): boolean {
  if (ownGiven.size === 0) ownIdentity();
  return ownGiven.has(encoded);
}

/**
 * The identity of process `pid` on this host, read alone and synchronously,
 * for a record that names another process of this machine (a drive's session
 * lease names the driver, not the command writing it): an empty start time
 * when the process table cannot be read or has no such process.
 */
function identityOfPid(pid: number): ProcessIdentity {
  if (pid === process.pid) return ownIdentity();
  const row = processRow(pid);
  return {
    ...thisHost(),
    pid,
    start: row === null || row === "absent" ? "" : row.start,
  };
}

/**
 * The identity a lock, a lease or a claim records for process `pid` of this
 * host, for `isAliveSync` to judge later: with its start time where reading
 * it is one `ps`, and without it on Windows, where reading it costs a
 * PowerShell start and the quick check does not read it.
 */
export function lockIdentity(pid = process.pid): ProcessIdentity {
  if (process.platform === "win32")
    return { ...thisHost(), host: hostname(), pid, start: "" };
  return identityOfPid(pid);
}

/** The identity a record in the earlier pid-only form stands for: this host, no start time. */
export function legacyIdentity(pid: number): ProcessIdentity {
  return { hostId: "", host: "", bootId: "", pid, start: "" };
}

function identityOf(row: ProcessRow, here: HostIdentity): ProcessIdentity {
  return {
    hostId: here.hostId,
    host: here.host,
    bootId: here.bootId,
    pid: row.pid,
    start: row.start,
  };
}

const PROBE_TIMEOUT_MS = 5000;

function parseRowOutput(
  pid: number,
  code: number | null,
  out: string,
  err: string,
  windows: boolean,
): ProcessRow | "absent" | null {
  if (noSuchProcess(code, out, err, windows)) return "absent";
  if (code !== 0) return null;
  const rows = (windows ? parseWindowsProcessTable : parsePosixProcessTable)(
    out,
  );
  return rows === null ? null : (rows.find((r) => r.pid === pid) ?? "absent");
}

const MAX_ROW_BYTES = 1024 * 1024;

/**
 * One process's row, read alone without blocking the event loop: `"absent"`
 * when the table answered and has no such process, `null` when it cannot be
 * read.
 */
function processRowAsync(
  pid: number,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ProcessRow | "absent" | null> {
  if (!Number.isSafeInteger(pid) || pid < 1) return Promise.resolve("absent");
  const windows = process.platform === "win32";
  const argv = rowProbe(pid, windows);
  return new Promise((resolve) => {
    const child = fixtureObserver(() =>
      spawn(argv[0] as string, argv.slice(1), {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LC_ALL: "C" },
        windowsHide: true,
      }),
    );
    let output = "";
    let stderrTail = "";
    let done = false;
    const finish = (row: ProcessRow | "absent" | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(row);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch (error) {
        swallow(error, "single-process probe already exited");
      }
      finish(null);
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output) > MAX_ROW_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch (error) {
          swallow(error, "single-process probe already exited");
        }
        finish(null);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
    });
    child.on("error", (error) => {
      swallow(error, "no process table to read");
      finish(null);
    });
    child.on("close", (code) => {
      finish(parseRowOutput(pid, code, output, stderrTail, windows));
    });
  });
}

/**
 * One process's row, read alone: `"absent"` when the table answered and has
 * no such process, `null` when it cannot be read.
 */
export function processRow(
  pid: number,
  timeoutMs = PROBE_TIMEOUT_MS,
): ProcessRow | "absent" | null {
  if (!Number.isSafeInteger(pid) || pid < 1) return "absent";
  const windows = process.platform === "win32";
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = fixtureObserver(() =>
      Bun.spawnSync(rowProbe(pid, windows), {
        env: { ...process.env, LC_ALL: "C" },
        timeout: timeoutMs,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
  } catch (error) {
    swallow(error, "no process table to read");
    return null;
  }
  return parseRowOutput(
    pid,
    result.exitCode,
    result.stdout?.toString() ?? "",
    result.stderr?.toString() ?? "",
    windows,
  );
}

/** The command that reads one process's row: the same columns `processTable` reads. */
function rowProbe(pid: number, windows: boolean): string[] {
  return windows
    ? [
        "powershell.exe",
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object ProcessId, ParentProcessId, @{Name='CreationDate';Expression={if ($null -ne $_.CreationDate) {$_.CreationDate.ToUniversalTime().ToString('o')} else {$null}}}, CommandLine | ConvertTo-Json -Compress`,
      ]
    : ["ps", "-p", String(pid), "-o", "pid=,ppid=,pgid=,lstart=,stat=,args="];
}

/**
 * Whether a probe answered that no process has the pid: `ps -p` exits 1 and
 * prints nothing, not even an error (a `ps` that fails says why on its error
 * output); the Windows query succeeds and prints nothing.
 */
function noSuchProcess(
  code: number | null,
  out: string,
  err: string,
  windows: boolean,
): boolean {
  if (out.trim() !== "") return false;
  return windows ? code === 0 : code === 1 && err.trim() === "";
}

/** Whether two records name one machine: by host id when both have one, else by name, an empty name being this host. */
export function sameHost(a: HostSide, b: HostSide): boolean {
  if (a.hostId && b.hostId) return a.hostId === b.hostId;
  return a.host === "" || b.host === "" || a.host === b.host;
}

/**
 * How `recorded` stands to `current`, the identity of whatever process now
 * has the same pid on the judge's host: the same process, a process that has
 * ended (an earlier boot, or a reused pid), a process on another host, or
 * another process altogether; `"unknown"` when the two start times may be one
 * start read in two time zones.
 */
export function relate(
  recorded: ProcessIdentity,
  current: ProcessIdentity,
): "same" | "dead" | "foreign" | "other" | "unknown" {
  if (!sameHost(recorded, current)) return "foreign";
  if (recorded.bootId && current.bootId && recorded.bootId !== current.bootId)
    return "dead";
  if (recorded.pid !== current.pid) return "other";
  if (recorded.start && current.start) {
    const starts = compareStarts(recorded.start, current.start);
    if (starts === "differ") return "dead";
    if (starts === "shifted") return "unknown";
  }
  return "same";
}

/** A recorded identity as a person reads it. */
export function describeIdentity(identity: ProcessIdentity): string {
  const where = identity.host === "" ? "this host" : identity.host;
  const since = identity.start === "" ? "" : `, started ${identity.start}`;
  return `pid ${identity.pid} on ${where}${since}`;
}

/** The judgement that needs no process table: another host, or an earlier boot of this one. */
function placed(
  identity: ProcessIdentity,
  here: HostIdentity,
): Liveness | null {
  const at = relate(identity, { ...here, pid: identity.pid, start: "" });
  if (at === "foreign")
    return failed(
      "foreign",
      `${describeIdentity(identity)} is on another host, whose processes this one cannot see`,
    );
  if (at === "dead")
    return ok({
      state: "dead",
      reason: `${describeIdentity(identity)} ran before this host last restarted`,
    });
  return null;
}

/** Judge a recorded identity against one read of the process table (`null` when it could not be read). */
export function judge(
  identity: ProcessIdentity,
  rows: ProcessRow[] | null,
  here: HostIdentity = thisHost(),
): Liveness {
  const elsewhere = placed(identity, here);
  if (elsewhere !== null) return elsewhere;
  if (rows === null)
    return failed("unreadable", "the process table cannot be read");
  return judgeRow(identity, rows.find((r) => r.pid === identity.pid) ?? null);
}

function judgeRow(identity: ProcessIdentity, row: ProcessRow | null): Liveness {
  const pid = identity.pid;
  if (row === null)
    return ok({ state: "dead", reason: `no process has pid ${pid} now` });
  if (identity.start === "")
    return failed(
      "unverifiable",
      `pid ${pid} answers, but its start time was not recorded, so a reused pid cannot be told apart`,
    );
  const moved = otherStart(identity, row);
  if (moved !== null) return moved;
  if (row.stat.startsWith("Z"))
    return ok({ state: "dead", reason: `pid ${pid} has exited` });
  if (row.start === "")
    return failed("unreadable", `the start time of pid ${pid} cannot be read`);
  return ok({ state: "alive", reason: `pid ${pid} still runs` });
}

/**
 * The verdict when the pid's process reports another start time than the one
 * recorded: a reused pid, unless the two differ by whole quarter hours within
 * the widest gap between two time zones, which is one start read in two
 * zones; `null` when the start times agree or the current one is unread.
 */
function otherStart(
  identity: ProcessIdentity,
  row: ProcessRow,
): Liveness | null {
  if (row.start === "" || row.start === identity.start) return null;
  if (compareStarts(row.start, identity.start) === "shifted")
    return failed(
      "unverifiable",
      `pid ${identity.pid} started ${row.start}, which is ${identity.start} read in another time zone, so a reused pid cannot be told apart`,
    );
  return ok({
    state: "dead",
    reason: `pid ${identity.pid} now belongs to a process started ${row.start}, not the one started ${identity.start}`,
  });
}

const QUARTER_HOUR_MS = 900_000;
const WIDEST_ZONE_GAP_MS = 26 * 3_600_000;

/**
 * A start time as milliseconds on a civil clock with no time zone, so the
 * judge's own zone and its daylight-saving gaps cannot move it: the process
 * table's `Www Mon DD HH:MM:SS YYYY` read as UTC, an ISO time as it is;
 * `NaN` for any other text.
 */
function civilMs(text: string): number {
  return processStartMs(text, "UTC");
}

/**
 * How two start times of one pid compare: `"same"`, `"differ"` (two
 * processes), or `"shifted"` when they differ by whole quarter hours within
 * the widest gap between two time zones, which is one start read in two
 * zones and cannot be told from a reused pid.
 */
function compareStarts(a: string, b: string): "same" | "differ" | "shifted" {
  if (a === b) return "same";
  const gap = Math.abs(civilMs(a) - civilMs(b));
  return gap > 0 && gap <= WIDEST_ZONE_GAP_MS && gap % QUARTER_HOUR_MS === 0
    ? "shifted"
    : "differ";
}

/** Judge a recorded identity, probing that one process when its host and boot are this one's. */
export async function isAlive(
  identity: ProcessIdentity,
  here: HostIdentity = thisHost(),
): Promise<Liveness> {
  const elsewhere = placed(identity, here);
  if (elsewhere !== null) return elsewhere;
  const pid = identity.pid;
  if (!Number.isSafeInteger(pid) || pid < 1)
    return ok({ state: "dead", reason: `no process has pid ${pid} now` });
  const key = encodeIdentity(identity);
  if (!pidAnswers(pid)) {
    confirmed.delete(key);
    return ok({ state: "dead", reason: `no process has pid ${pid} now` });
  }
  if (identity.start === "")
    return failed(
      "unverifiable",
      `pid ${pid} answers, but its start time was not recorded, so a reused pid cannot be told apart`,
    );
  const cached = checkConfirmed(key, pid);
  if (cached !== null) return cached;
  const row = await processRowAsync(pid);
  if (row === null || (row === "absent" && pidAnswers(pid)))
    return failed("unreadable", "the process table cannot be read");
  const verdict = judgeRow(identity, row === "absent" ? null : row);
  if (verdict.ok && verdict.value.state === "alive" && row !== "absent")
    rememberConfirmed(key, row);
  else confirmed.delete(key);
  return verdict;
}

/**
 * Judge a lock's holder without the whole process table: a signal check for
 * the pid, then that one process's start time, except on Windows, where a pid
 * that answers keeps its lock. A caller waiting under a deadline
 * (`performance.now()` milliseconds) passes it, and the start time is read
 * only within the time left: with none, the verdict is unreadable.
 */
export function isAliveSync(
  identity: ProcessIdentity,
  here: HostIdentity = thisHost(),
  deadline?: number,
): Liveness {
  return (
    placed(identity, here) ??
    signalCheck(identity) ??
    startCheck(identity, deadline)
  );
}

/** What the signal check alone settles; `null` when the start time must be read. */
function signalCheck(identity: ProcessIdentity): Liveness | null {
  const pid = identity.pid;
  if (!Number.isSafeInteger(pid) || pid < 1)
    return failed("unverifiable", `pid ${pid} cannot belong to a process`);
  const key = encodeIdentity(identity);
  if (!pidAnswers(pid)) {
    confirmed.delete(key);
    return ok({ state: "dead", reason: `no process has pid ${pid} now` });
  }
  if (identity.start === "")
    return failed(
      "unverifiable",
      `pid ${pid} answers, and without a recorded start time a reused pid cannot be told apart`,
    );
  if (process.platform === "win32")
    return failed(
      "unverifiable",
      `pid ${pid} answers; this check does not read a creation time on Windows, so a reused pid cannot be told apart`,
    );
  return checkConfirmed(key, pid);
}

/** Read the pid's start time and judge it, remembering a holder confirmed alive. */
function startCheck(identity: ProcessIdentity, deadline?: number): Liveness {
  const left =
    deadline === undefined ? PROBE_TIMEOUT_MS : deadline - performance.now();
  if (left < 1)
    return failed("unreadable", "no time is left to read the process table");
  const row = processRow(
    identity.pid,
    Math.min(PROBE_TIMEOUT_MS, Math.ceil(left)),
  );
  // A pid that still answers the signal check yet is missing from the table
  // is a table this check cannot trust, not a process that ended.
  if (row === null || (row === "absent" && pidAnswers(identity.pid)))
    return failed("unreadable", "the process table cannot be read");
  const verdict = judgeRow(identity, row === "absent" ? null : row);
  const key = encodeIdentity(identity);
  if (verdict.ok && verdict.value.state === "alive" && row !== "absent")
    rememberConfirmed(key, row);
  else confirmed.delete(key);
  return verdict;
}

interface ConfirmedEntry {
  at: number;
  linuxTicks?: string;
}

interface LinuxProcStat {
  state: string;
  ppid: number;
  pgid: number;
  ticks: string;
}

/**
 * Holders whose start time `isAlive` or `isAliveSync` read as theirs, and
 * when. Bounded so long-lived daemons never retain exited holders; on Linux
 * `/proc/<pid>/stat` verifies state and start ticks directly without re-forking
 * `ps` and catches zombies immediately.
 */
const confirmed = new Map<string, ConfirmedEntry>();
const RECONFIRM_MS = 10_000;
const CONFIRMED_MAX = 256;

function readLinuxProcStat(pid: number): LinuxProcStat | "absent" | null {
  if (process.platform !== "linux") return null;
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ESRCH") return "absent";
    swallow(error, "proc stat unavailable; falling back to ps");
    return null;
  }
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const [state, ppid, pgrp] = fields;
  const ticks = fields[19];
  if (!state || !ticks || !/^\d+$/.test(ticks)) return null;
  return {
    state,
    ppid: Number(ppid),
    pgid: Number(pgrp),
    ticks,
  };
}

function checkConfirmed(key: string, pid: number): Liveness | null {
  const seen = confirmed.get(key);
  if (seen === undefined) return null;
  const now = currentMs();
  if (seen.linuxTicks !== undefined) {
    const stat = readLinuxProcStat(pid);
    if (stat === "absent") {
      confirmed.delete(key);
      return ok({ state: "dead", reason: `no process has pid ${pid} now` });
    }
    if (stat !== null) {
      if (stat.state === "Z") {
        confirmed.delete(key);
        return ok({ state: "dead", reason: `pid ${pid} has exited` });
      }
      if (stat.ticks === seen.linuxTicks) {
        confirmed.delete(key);
        confirmed.set(key, { at: now, linuxTicks: seen.linuxTicks });
        return ok({ state: "alive", reason: `pid ${pid} still runs` });
      }
      confirmed.delete(key);
      return null;
    }
  }
  if (now - seen.at < RECONFIRM_MS) {
    confirmed.delete(key);
    confirmed.set(key, seen);
    return ok({ state: "alive", reason: `pid ${pid} still runs` });
  }
  confirmed.delete(key);
  return null;
}

function rememberConfirmed(key: string, row: ProcessRow): void {
  const now = currentMs();
  const stat = readLinuxProcStat(row.pid);
  const linuxTicks =
    stat !== null &&
    stat !== "absent" &&
    stat.state !== "Z" &&
    stat.ppid === row.ppid &&
    stat.pgid === row.pgid
      ? stat.ticks
      : undefined;
  confirmed.delete(key);
  if (confirmed.size >= CONFIRMED_MAX) {
    for (const [oldKey, entry] of confirmed) {
      if (entry.linuxTicks === undefined && now - entry.at >= RECONFIRM_MS)
        confirmed.delete(oldKey);
    }
    while (confirmed.size >= CONFIRMED_MAX) {
      const oldest = confirmed.keys().next().value;
      if (oldest === undefined) break;
      confirmed.delete(oldest);
    }
  }
  confirmed.set(
    key,
    linuxTicks === undefined ? { at: now } : { at: now, linuxTicks },
  );
}

/** Whether a signal check finds `pid`: one owned by another user still answers. */
function pidAnswers(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

/** An identity as one line of JSON, the form tokens and lock files carry. */
export function encodeIdentity(identity: ProcessIdentity): string {
  return JSON.stringify({
    hostId: identity.hostId,
    host: identity.host,
    bootId: identity.bootId,
    pid: identity.pid,
    ...(identity.pgid === undefined ? {} : { pgid: identity.pgid }),
    start: identity.start,
  });
}

/** An identity read back from `encodeIdentity`'s form, or a record that lacks the later fields; `null` when it is not one. */
export function decodeIdentity(value: unknown): ProcessIdentity | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      swallow(error, "not a recorded identity");
      return null;
    }
  }
  if (!isRecord(parsed)) return null;
  const { hostId = "", host, bootId = "", pid, pgid, start } = parsed;
  if (
    typeof hostId !== "string" ||
    typeof host !== "string" ||
    typeof bootId !== "string" ||
    typeof start !== "string" ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    (pgid !== undefined &&
      (typeof pgid !== "number" || !Number.isSafeInteger(pgid) || pgid < 1))
  )
    return null;
  return {
    hostId,
    host,
    bootId,
    pid,
    start,
    ...(pgid === undefined ? {} : { pgid }),
  };
}

/**
 * What a holder holds: who, under which generation (raised by every takeover,
 * so a holder that was replaced can tell), since when, when it last renewed
 * and when it expires unless renewed again. Times are ISO strings.
 */
export interface Lease {
  holder: ProcessIdentity;
  generation: number;
  startedAt: string;
  renewedAt: string;
  expiresAt: string;
}

/** A new lease for `holder` under `generation`, expiring `ttlMin` minutes from `now`. */
export function takeLease(
  holder: ProcessIdentity,
  generation: number,
  now: Temporal.Instant = Temporal.Now.instant(),
  ttlMin = SESSION_LEASE_MIN,
): Lease {
  const at = isoOf(now);
  return {
    holder,
    generation,
    startedAt: at,
    renewedAt: at,
    expiresAt: isoFromMs(now.epochMilliseconds + ttlMin * 60_000),
  };
}

/** The same lease, renewed at `now` for another `ttlMin` minutes. */
export function renewLease(
  lease: Lease,
  now: Temporal.Instant = Temporal.Now.instant(),
  ttlMin = SESSION_LEASE_MIN,
): Lease {
  return {
    ...lease,
    renewedAt: isoOf(now),
    expiresAt: isoFromMs(now.epochMilliseconds + ttlMin * 60_000),
  };
}

/**
 * Whether a lease no longer holds: its expiry has passed, or its holder was
 * judged dead. An expiry that does not read keeps the lease, since an
 * unreadable record is no evidence of abandonment.
 */
export function isStale(
  lease: Lease,
  now: Temporal.Instant = Temporal.Now.instant(),
  holder?: Liveness,
): boolean {
  if (holder?.ok && holder.value.state === "dead") return true;
  const expires = parseMs(lease.expiresAt);
  return Number.isFinite(expires) && now.epochMilliseconds >= expires;
}

/**
 * The fence before an act that cannot be undone: a holder that took
 * generation `expected` may act only while the lease still reads `actual`
 * equal to it. A later generation means another holder took over; an earlier
 * one means an older copy of the lease was put back.
 */
export function fence(
  expected: number,
  actual: number,
): Outcome<number, "superseded" | "regressed"> {
  if (actual === expected) return ok(actual);
  return actual > expected
    ? failed(
        "superseded",
        `the lease is at generation ${actual}: another holder took it over from generation ${expected}`,
      )
    : failed(
        "regressed",
        `the lease reads generation ${actual}, older than the ${expected} this holder took: an older copy was put back`,
      );
}
