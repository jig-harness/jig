// Liveness and final admission for the generation files that outlive a launcher.
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join as at } from "node:path";
import {
  preciseLinuxIdentity,
  preciseLinuxSubtree,
  processStartMs,
  processTable,
  type ProcessRow as PsRow,
} from "../../../../../../plugin/shared/process-table.ts";
import { identityPrecisionUnavailable } from "../../../../../../plugin/shared/process-uncertainty.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";

/** A generation directory this young with no pid recorded is mid-creation. */
const CLAIM_GRACE_MS = 10_000;

export interface Result {
  exitCode: number;
  signal: string | null;
  /** Whether the runner spawned the requested command before it settled. */
  started?: boolean;
  /** Whether the command was safely handed off to launch's supervision. */
  startupSucceeded?: boolean;
  /** Why the runner itself ended the command (deadline, unwritable log). */
  note?: string;
  /** Registry authorities require a boolean; only legacy public results may omit it. */
  treeWitnessed?: boolean;
}

function decodeTimeZone(encoded: string | undefined): string | undefined {
  if (encoded === undefined) return undefined;
  try {
    const zone: unknown = JSON.parse(encoded);
    return typeof zone === "string" && !zone.includes("\0") ? zone : undefined;
  } catch (error) {
    swallow(error, "launch timezone is unavailable");
    return undefined;
  }
}

function readPidRecord(
  dir: string,
  name: string,
): { pid: number; start: string; timeZone?: string } | null {
  try {
    const [number, start = "", zone] = readFileSync(at(dir, name), "utf8")
      .trim()
      .split("\n");
    const pid = Number(number);
    const timeZone = decodeTimeZone(zone);
    return Number.isSafeInteger(pid) && pid > 0
      ? { pid, start, ...(timeZone !== undefined ? { timeZone } : {}) }
      : null;
  } catch (error) {
    swallow(error, "pid record is unavailable");
    return null;
  }
}

export function readPid(dir: string, name: string): number | null {
  return readPidRecord(dir, name)?.pid ?? null;
}

function readRunnerStart(dir: string, pid: number): string {
  try {
    const identity: unknown = JSON.parse(
      readFileSync(at(dir, "runner.identity.json"), "utf8"),
    );
    return identity !== null &&
      typeof identity === "object" &&
      "pid" in identity &&
      identity.pid === pid &&
      "start" in identity &&
      typeof identity.start === "string"
      ? identity.start
      : "";
  } catch (error) {
    swallow(error, "runner identity is unavailable");
    return "";
  }
}

/** The registered authority remains available if a public result copy cannot be written. */
function registeredResultFile(dir: string): string | "unreadable" | null {
  const identity = at(dir, "runner.identity.json");
  if (!existsSync(identity)) return null;
  try {
    const record: unknown = JSON.parse(readFileSync(identity, "utf8"));
    if (!record || typeof record !== "object") return "unreadable";
    if (!("resultFile" in record)) return null;
    return typeof record.resultFile === "string" &&
      isAbsolute(record.resultFile)
      ? record.resultFile
      : "unreadable";
  } catch {
    return "unreadable";
  }
}

export function readResult(dir: string): Result | "unreadable" | null {
  let file = at(dir, "result.json");
  const publicResult = existsSync(file);
  if (!publicResult) {
    const authority = registeredResultFile(dir);
    if (authority === "unreadable") return authority;
    if (authority === null || !existsSync(authority)) return null;
    file = authority;
  }
  try {
    const result: unknown = JSON.parse(readFileSync(file, "utf8"));
    return decodeResult(result, publicResult);
  } catch {
    return "unreadable";
  }
}

function decodeResult(
  result: unknown,
  publicResult: boolean,
): Result | "unreadable" {
  if (!isRecord(result)) return "unreadable";
  const { exitCode, signal, note, treeWitnessed, started, startupSucceeded } =
    result;
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode))
    return "unreadable";
  if (
    typeof treeWitnessed !== "boolean" &&
    (!publicResult || treeWitnessed !== undefined)
  )
    return "unreadable";
  return {
    exitCode,
    signal: typeof signal === "string" ? signal : null,
    ...(typeof started === "boolean" ? { started } : {}),
    ...(typeof startupSucceeded === "boolean" ? { startupSucceeded } : {}),
    ...(typeof note === "string" ? { note } : {}),
    ...(typeof treeWitnessed === "boolean" ? { treeWitnessed } : {}),
  };
}

export function killZero(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Never walk from a root whose process number belongs to another identity. */
function liveTree(
  roots: RecordedPid[],
  rows: PsRow[],
  timeZone: string | undefined,
): boolean {
  const children = new Map<number, PsRow[]>();
  for (const row of rows) {
    let list = children.get(row.ppid);
    if (list === undefined) {
      list = [];
      children.set(row.ppid, list);
    }
    list.push(row);
  }
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const stack = [...roots];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const root = stack.pop() as RecordedPid;
    if (seen.has(root.pid)) continue;
    const row = byPid.get(root.pid);
    if (row && reusedAfterRecording(row, root, timeZone)) continue;
    seen.add(root.pid);
    if (row && !row.stat.startsWith("Z")) return true;
    for (const c of children.get(root.pid) ?? [])
      stack.push({ pid: c.pid, start: c.start, recordedAt: null });
  }
  return false;
}

/** Slack for coarse file timestamps against the process creation clock. */
const RECORD_CLOCK_SLACK_MS = 2000;

/** POSIX text from a legacy generation has no timezone provenance. */
function reusedAfterRecording(
  row: PsRow,
  root: RecordedPid,
  timeZone: string | undefined,
): boolean {
  if (
    (timeZone !== undefined || process.platform === "win32") &&
    root.start &&
    row.start
  )
    return (
      row.start !== root.start &&
      !identityPrecisionUnavailable(root.start, row.start)
    );
  const { recordedAt } = root;
  if (recordedAt === null) return false;
  const created = processStartMs(row.start, timeZone);
  return (
    Number.isFinite(created) && created > recordedAt + RECORD_CLOCK_SLACK_MS
  );
}

/** Unwitnessed work retains its evidence and excludes another launch. */
function unresolvedResult(result: Result | "unreadable" | null): boolean {
  return result === "unreadable" || result?.treeWitnessed === false;
}

interface RecordedPid {
  pid: number;
  start: string;
  /** When the pid file was written; null when its time is unreadable. */
  recordedAt: number | null;
}

function recordedPidFiles(dir: string): RecordedPid[] {
  const recorded: RecordedPid[] = [];
  for (const name of ["launcher.pid", "runner.pid", "cmd.pid"]) {
    const record = readPidRecord(dir, name);
    if (record === null) continue;
    let recordedAt: number | null = null;
    try {
      recordedAt = statSync(at(dir, name)).mtimeMs;
    } catch {
      // Unreadable time: the pid stays a root, and is never judged reused.
    }
    const start =
      record.start ||
      (name === "runner.pid" ? readRunnerStart(dir, record.pid) : "");
    recorded.push({ pid: record.pid, start, recordedAt });
  }
  return recorded;
}

function unrecordedClaimRunning(dir: string): boolean {
  try {
    return currentMs() - statSync(dir).mtimeMs < CLAIM_GRACE_MS;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The pid records, per generation, that `running` judged not live. */
export type SettledRecords = Map<string, RecordedPid[]>;

const sameRecord = (a: RecordedPid, b: RecordedPid): boolean =>
  a.pid === b.pid &&
  a.start === b.start &&
  a.recordedAt !== null &&
  a.recordedAt === b.recordedAt;

/**
 * Terminal proof is re-read after native enumeration, which may outlive its writer.
 *
 * When the launch reads as not running, the records that verdict covered go
 * into `settled`, so synchronous admission keeps the identity-aware answer
 * rather than re-asking a bare signal probe that a reused number satisfies.
 */
export async function running(
  dir: string,
  settled?: SettledRecords,
): Promise<boolean> {
  const result = readResult(dir);
  if (result !== null) return unresolvedResult(result);
  const launcher = readPidRecord(dir, "launcher.pid");
  if (launcher === null) return unrecordedClaimRunning(dir);
  const { timeZone } = launcher;
  const snapshotStarted = currentMs();
  // Read records after enumeration. A writer can hand off to a newly recorded
  // runner and exit before enumeration completes.
  const snapshot = await processTable(undefined, timeZone);
  const rawRows =
    readPidRecord(dir, "launcher.pid")?.timeZone === timeZone ? snapshot : null;
  const roots = recordedPidFiles(dir);
  const terminal = readResult(dir);
  if (terminal !== null) return unresolvedResult(terminal);
  const rootPids = new Set(roots.map((root) => root.pid));
  const rows = rawRows === null ? null : preciseLinuxSubtree(rawRows, rootPids);
  if (rows !== null && liveTree(roots, rows, timeZone)) return true;
  const records = recordedPidFiles(dir);
  const probed = (recorded: RecordedPid) => {
    if (rows === null || rawRows === null) return true;
    // Do not override a recorded identity mismatch with a successful bare
    // pid probe, even if the record was written just before this snapshot.
    const row = (rootPids.has(recorded.pid) ? rows : rawRows).find(
      (candidate) => candidate.pid === recorded.pid,
    );
    const inspected =
      row === undefined || rootPids.has(recorded.pid)
        ? row
        : preciseLinuxIdentity(row);
    if (
      inspected !== undefined &&
      reusedAfterRecording(inspected, recorded, timeZone)
    )
      return false;
    return (
      recorded.recordedAt === null ||
      recorded.recordedAt >= snapshotStarted - RECORD_CLOCK_SLACK_MS
    );
  };
  if (records.some((recorded) => probed(recorded) && killZero(recorded.pid)))
    return true;
  settled?.set(
    dir,
    records.filter(
      (recorded) =>
        probed(recorded) || roots.some((root) => sameRecord(root, recorded)),
    ),
  );
  return false;
}

/**
 * Synchronous final validation: a live writer can still publish unresolved
 * completion. A record `running` already settled is not probed again; a new or
 * rewritten one is.
 */
export function blocksAdmission(dir: string, settled: SettledRecords): boolean {
  const result = readResult(dir);
  if (result !== null) return unresolvedResult(result);
  const known = settled.get(dir) ?? [];
  const records = recordedPidFiles(dir);
  return records.length > 0
    ? records.some(
        (recorded) =>
          !known.some((done) => sameRecord(done, recorded)) &&
          killZero(recorded.pid),
      )
    : unrecordedClaimRunning(dir);
}
