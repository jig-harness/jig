/**
 * Read a Codex subscription account's live usage windows from the rollout
 * telemetry Codex writes under `<configDir>/sessions/` (`CODEX_HOME`).
 *
 * Windows are classified by `window_minutes` (`<= 24h` is `short`, `> 24h` is
 * `weekly`), never by `primary` vs `secondary`, matching `drive-pr`'s Codex
 * quota adapter.
 *
 * A reading is taken only from a rollout the directory's own login created
 * (`codex-login.ts`): two accounts' directories can share one `sessions`
 * directory, and a record another login wrote carries that login's usage.
 */
import {
  closeSync,
  type Dirent,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { swallow } from "../errors.ts";
import {
  type CodexLogin,
  createdBy,
  namesTooLittle,
  readCodexLogin,
  rolloutCreator,
} from "./codex-login.ts";
import { currentMs, isoFromMs, parseMs } from "../time.ts";
import type { LiveQuotaReading, LiveQuotaWindow } from "./port.ts";

/**
 * Every rollout is stat'ed, because a resumed session appends to its original
 * dated directory, so no directory can be ruled out by its name. The time
 * budget bounds the walk; this count only bounds what it holds in memory.
 */
const MAX_SCAN_ENTRIES = 200_000;
const MAX_SCAN_MS = 2000;
const TAIL_BYTES = 256 * 1024;
const INSTANT_LIMIT_MS = 8.64e15;
const MTIME_SKEW_MARGIN_MS = 60_000;
const MAX_FILES_READ = 64;

interface ParsedWindow {
  name: "short" | "weekly";
  usedPercent: number;
  resetsAt: string;
  durationSec?: number;
}

interface CandidateFile {
  path: string;
  mtimeMs: number;
}

interface ScanState {
  files: CandidateFile[];
  scanned: number;
  truncated: boolean;
  statFailed: boolean;
  deadlineMs: number;
}

interface ScanOutcome {
  files: CandidateFile[];
  truncated: boolean;
  error: string | null;
}

interface RecordReading {
  ts: number;
  ok: boolean;
  windows: LiveQuotaWindow[];
  reachedType: string | null;
  error?: string;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseWindowSlot(value: unknown): ParsedWindow | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  const windowMinutes = finiteNumber(o.window_minutes);
  const resetsAtSec = finiteNumber(o.resets_at);
  const usedPercent = finiteNumber(o.used_percent);
  if (windowMinutes === null || windowMinutes <= 0) return null;
  if (resetsAtSec === null || usedPercent === null) return null;
  const resetMs = Math.trunc(resetsAtSec * 1000);
  if (Math.abs(resetMs) > INSTANT_LIMIT_MS) return null;
  if (usedPercent < 0 || usedPercent > 100) return null;
  const durationSec = windowMinutes * 60;
  return {
    name: windowMinutes <= 24 * 60 ? "short" : "weekly",
    usedPercent,
    resetsAt: isoFromMs(resetMs),
    ...(Number.isFinite(durationSec) ? { durationSec } : {}),
  };
}

/** The file's last bytes; `""` for a file that is gone, `null` when it could not be read. */
function readTail(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return "";
    const length = Math.min(size, TAIL_BYTES);
    const offset = size - length;
    const buf = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const n = readSync(fd, buf, filled, length - filled, offset + filled);
      if (n <= 0) break;
      filled += n;
    }
    return buf.subarray(0, filled).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    swallow(error, `could not read Codex rollout ${path}`);
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (error) {
        swallow(error, `could not close Codex rollout ${path}`);
      }
    }
  }
}

function consumeScanSlot(state: ScanState): boolean {
  if (state.scanned >= MAX_SCAN_ENTRIES || currentMs() > state.deadlineMs) {
    state.truncated = true;
    return false;
  }
  state.scanned++;
  return true;
}

function recordJsonlFile(dir: string, name: string, state: ScanState): void {
  const fullPath = join(dir, name);
  try {
    state.files.push({ path: fullPath, mtimeMs: statSync(fullPath).mtimeMs });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      state.statFailed = true;
  }
}

function readDirEntries(
  dir: string,
  depth: number,
  state: ScanState,
): { entries: Dirent[] } | { error: string | null } {
  try {
    return { entries: readdirSync(dir, { withFileTypes: true }) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (depth === 0)
      return {
        error:
          code === "ENOENT"
            ? `no Codex sessions directory at ${dir}`
            : `could not read Codex sessions directory ${dir}: ${(error as Error).message}`,
      };
    if (code !== "ENOENT") state.statFailed = true;
    return { error: null };
  }
}

function walkDir(dir: string, depth: number, state: ScanState): string | null {
  const read = readDirEntries(dir, depth, state);
  if ("error" in read) return read.error;
  for (const entry of read.entries) {
    if (entry.isDirectory() || !entry.name.endsWith(".jsonl")) continue;
    if (!consumeScanSlot(state)) return null;
    recordJsonlFile(dir, entry.name, state);
  }
  if (depth >= 3) return null;
  const dirs = read.entries
    .filter((e) => e.isDirectory())
    .sort((a, b) => b.name.localeCompare(a.name));
  for (const entry of dirs) {
    if (!consumeScanSlot(state)) return null;
    walkDir(join(dir, entry.name), depth + 1, state);
    if (state.truncated) return null;
  }
  return null;
}

function scanRolloutFiles(sessionsDir: string): ScanOutcome {
  const state: ScanState = {
    files: [],
    scanned: 0,
    truncated: false,
    statFailed: false,
    deadlineMs: currentMs() + MAX_SCAN_MS,
  };
  const rootError = walkDir(sessionsDir, 0, state);
  if (rootError !== null)
    return { files: [], truncated: false, error: rootError };
  state.files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    files: state.files,
    truncated: state.truncated || state.statFailed,
    error: null,
  };
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  if (!line.includes('"rate_limits"')) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (error) {
    swallow(error, "ignoring non-JSON rollout line");
    return null;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function extractRateLimits(
  line: string,
): { ts: number; limits: Record<string, unknown> } | null {
  const record = parseJsonObject(line);
  if (record?.type !== "event_msg" || typeof record.timestamp !== "string")
    return null;
  const ts = parseMs(record.timestamp);
  if (!Number.isFinite(ts)) return null;
  const payload = asObject(record.payload);
  if (payload?.type !== "token_count") return null;
  const limits = asObject(payload.rate_limits);
  return limits?.limit_id === "codex" ? { ts, limits } : null;
}

function orderedWindows(
  primary: ParsedWindow | null,
  secondary: ParsedWindow | null,
  reached: string | null,
): LiveQuotaWindow[] {
  const byName = new Map<"short" | "weekly", LiveQuotaWindow>();
  const slots: Array<["primary" | "secondary", ParsedWindow | null]> = [
    ["primary", primary],
    ["secondary", secondary],
  ];
  for (const [slotName, parsedWin] of slots) {
    if (parsedWin === null) continue;
    const isReached = reached === slotName || parsedWin.usedPercent >= 100;
    const existing = byName.get(parsedWin.name);
    if (existing === undefined || parsedWin.usedPercent > existing.percent) {
      byName.set(parsedWin.name, {
        name: parsedWin.name,
        status: isReached ? "rate-limited" : "ok",
        percent: parsedWin.usedPercent,
        resetsAt: parsedWin.resetsAt,
        ...(parsedWin.durationSec === undefined
          ? {}
          : { durationSec: parsedWin.durationSec }),
      });
    }
  }
  const ordered: LiveQuotaWindow[] = [];
  const shortWin = byName.get("short");
  const weeklyWin = byName.get("weekly");
  if (shortWin !== undefined) ordered.push(shortWin);
  if (weeklyWin !== undefined) ordered.push(weeklyWin);
  return ordered;
}

function parseTokenCountLine(line: string): RecordReading | null {
  const extracted = extractRateLimits(line);
  if (extracted === null) return null;
  const { ts, limits: l } = extracted;
  const primary = parseWindowSlot(l.primary);
  const secondary = parseWindowSlot(l.secondary);
  const reached =
    typeof l.rate_limit_reached_type === "string" &&
    l.rate_limit_reached_type !== ""
      ? l.rate_limit_reached_type
      : null;
  const malformed =
    (l.primary != null && primary === null) ||
    (l.secondary != null && secondary === null);
  if (malformed)
    return {
      ts,
      ok: false,
      windows: [],
      reachedType: reached,
      error:
        "a Codex rate_limits window in the newest rollout record is malformed",
    };
  const windows = orderedWindows(primary, secondary, reached);
  if (windows.length === 0)
    return {
      ts,
      ok: false,
      windows: [],
      reachedType: reached,
      error:
        "the newest Codex rate_limits record carried no readable usage windows",
    };
  return { ts, ok: true, windows, reachedType: reached };
}

function newestInBody(
  body: string,
  path: string,
  current: { reading: RecordReading; path: string } | null,
): { reading: RecordReading; path: string } | null {
  let best = current;
  for (const line of body.split("\n")) {
    const parsed = parseTokenCountLine(line);
    if (parsed === null) continue;
    if (best !== null) {
      if (parsed.ts < best.reading.ts) continue;
      if (parsed.ts === best.reading.ts && path !== best.path) continue;
    }
    best = { reading: parsed, path };
  }
  return best;
}

/** Rate-limit records passed over because another login, or no named login, created their rollout. */
interface Passed {
  foreign: number;
  unattributed: number;
}

/** What one scan of the candidate files has found so far. */
interface Scan {
  best: { reading: RecordReading; path: string } | null;
  unreadable: CandidateFile | null;
  unattributed: CandidateFile | null;
  passed: Passed;
}

interface NewestReading {
  best: RecordReading | null;
  incomplete: string | null;
  passed: Passed;
}

const UNREADABLE = Symbol("unreadable");
const UNATTRIBUTED = Symbol("unattributed");

/**
 * The tail of the rollout at `path` when `login` created it and it carries
 * `rate_limits`; `null` when it carries none or another login created it,
 * counting in `passed` a record another login, or no named login, created.
 * An unattributable record comes back as `UNATTRIBUTED`, so the caller can
 * judge whether it could have superseded the best attributable reading.
 */
function ownRateLimitsBody(
  path: string,
  login: CodexLogin,
  passed: Passed,
): string | null | typeof UNREADABLE | typeof UNATTRIBUTED {
  const body = readTail(path);
  if (body === null) return UNREADABLE;
  if (!body.includes('"rate_limits"')) return null;
  const creator = rolloutCreator(path);
  if (creator === undefined) return UNREADABLE;
  if (creator === null || namesTooLittle(creator, login)) {
    passed.unattributed++;
    return UNATTRIBUTED;
  }
  if (!createdBy(creator, login)) {
    passed.foreign++;
    return null;
  }
  return body;
}

/** Whether `file` could hold a reading newer than `best`, allowing for mtime skew. */
function supersedes(
  reading: RecordReading | null,
  file: CandidateFile,
): boolean {
  return reading === null || file.mtimeMs + MTIME_SKEW_MARGIN_MS >= reading.ts;
}

/** Fold one candidate file into the scan: a new best reading, or the file that keeps it unknown. */
function absorb(scan: Scan, file: CandidateFile, login: CodexLogin): void {
  const body = ownRateLimitsBody(file.path, login, scan.passed);
  if (body === UNREADABLE) scan.unreadable ??= file;
  else if (body === UNATTRIBUTED) scan.unattributed ??= file;
  else if (body !== null) scan.best = newestInBody(body, file.path, scan.best);
}

/** Why the newest reading is unknown although one was found, or `null` when it is known. */
function incompleteReason(
  unreadable: CandidateFile | null,
  unattributed: CandidateFile | null,
  best: RecordReading | null,
): string | null {
  if (unreadable !== null && supersedes(best, unreadable))
    return `rollout file ${unreadable.path} could not be read`;
  if (unattributed !== null && best !== null && supersedes(best, unattributed))
    return `rollout file ${unattributed.path} names no creating login this account can match, and could be newer than its best reading`;
  return null;
}

/**
 * The newest reading `login` created across `files` (newest mtime first).
 * `incomplete` names why a file left unexamined or unreadable, or an
 * unattributable one that could be newer than the best reading, leaves the
 * answer unknown; `passed` counts the records left out as another login's.
 */
function findNewestReading(
  files: readonly CandidateFile[],
  login: CodexLogin,
): NewestReading {
  const scan: Scan = {
    best: null,
    unreadable: null,
    unattributed: null,
    passed: { foreign: 0, unattributed: 0 },
  };
  let readCount = 0;
  for (const file of files) {
    if (readCount >= MAX_FILES_READ)
      return {
        best: scan.best?.reading ?? null,
        incomplete: `only the ${MAX_FILES_READ} newest rollout files were read`,
        passed: scan.passed,
      };
    if (scan.best !== null && !supersedes(scan.best.reading, file)) break;
    readCount++;
    absorb(scan, file, login);
  }
  const reading = scan.best?.reading ?? null;
  return {
    best: reading,
    incomplete: incompleteReason(scan.unreadable, scan.unattributed, reading),
    passed: scan.passed,
  };
}

/** Why no reading came from the directory's own login, naming the records left out. */
function noOwnReadingReason(sessionsDir: string, passed: Passed): string {
  const left: string[] = [];
  if (passed.foreign > 0)
    left.push(
      `${passed.foreign} rollout(s) with rate_limits were created by another login, so ${sessionsDir} is shared with another account`,
    );
  if (passed.unattributed > 0)
    left.push(
      `${passed.unattributed} rollout(s) with rate_limits name no creating login, or cannot be matched to this login's user`,
    );
  const base = `no Codex rate_limits telemetry from this account's own login found in rollouts under ${sessionsDir}`;
  return left.length === 0
    ? base
    : `${base}: ${left.join("; ")}; a reading is taken only from rollouts the account's own login created`;
}

/** Read the newest Codex usage telemetry for `configDir` (`CODEX_HOME`). */
export function readCodexQuotaWindows(configDir: string): LiveQuotaReading {
  const sessionsDir = join(configDir, "sessions");
  const login = readCodexLogin(configDir);
  if (!login.ok)
    return {
      ok: false,
      reason: `could not tell which login ${configDir} signs in as (${login.reason}); a usage reading is taken only from rollouts the account's own login created`,
    };
  const scan = scanRolloutFiles(sessionsDir);
  if (scan.error !== null) return { ok: false, reason: scan.error };
  if (scan.truncated)
    return {
      ok: false,
      truncated: true,
      reason: `Codex rollout scan under ${sessionsDir} was truncated before finishing`,
    };
  if (scan.files.length === 0)
    return {
      ok: false,
      reason: `no Codex rollout files found under ${sessionsDir}`,
    };

  const { best, incomplete, passed } = findNewestReading(
    scan.files,
    login.login,
  );
  if (incomplete !== null)
    return {
      ok: false,
      truncated: true,
      reason: `the newest Codex rate_limits telemetry under ${sessionsDir} is not known: ${incomplete}`,
    };
  if (best === null)
    return { ok: false, reason: noOwnReadingReason(sessionsDir, passed) };
  if (!best.ok)
    return {
      ok: false,
      reason: best.error ?? "Codex rate_limits telemetry could not be read",
    };
  return {
    ok: true,
    readAt: isoFromMs(best.ts),
    windows: best.windows,
    reachedType: best.reachedType,
  };
}
