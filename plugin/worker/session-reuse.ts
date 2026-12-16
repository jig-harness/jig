/**
 * `jig worker run --session-key`: lets sequential runs from one parent session
 * continue the same Claude Code harness session instead of starting cold.
 *
 * A session record under `<state>/sessions/` names the harness session a key
 * last used, where it ran and with which account, mode, role and model; the
 * next run resumes it only when all of those still match and the transcript
 * is still on disk, and starts fresh, with the reason in the manifest, when
 * not. A per-key lock keeps two runs from continuing one session at once.
 * Records expire with the workers TTL, and the reaper removes the transcript
 * a record points to along with it.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { MachineAccount } from "../dispatch/lib/machine-config.ts";
import { claudeCode } from "../shared/agent-harness/claude-code.ts";
import { isMapping } from "../shared/config-layers.ts";
import { swallow } from "../shared/errors.ts";
import { attempt, failed, ok, type Outcome } from "../shared/outcome.ts";
import { currentMs, isoFromMs, parseMs } from "../shared/time.ts";
import {
  type WorkerMode,
  type WorkerSessionResult,
  type WorkerStatus,
  workerStateRoot,
} from "./types.ts";

/** The directory under the worker state root that holds session records and locks. */
export const SESSIONS_DIR = "sessions";

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Modes whose working directory is stable across runs, so Claude finds its transcript again. */
const REUSABLE_MODES: readonly WorkerMode[] = ["ro", "inplace"];

export interface SessionRecord {
  version: 1;
  key: string;
  parent_session: string | null;
  harness: string;
  account: string;
  mode: WorkerMode;
  role: string;
  target_dir: string;
  model: string | null;
  config_dir: string;
  session_id: string;
  created_at: string;
  last_used_at: string;
}

/** Check `--session-key` and its one-brief limit. */
export function validateSessionRequest(
  key: string,
  briefCount: number,
): Outcome<string, "usage"> {
  if (!KEY_PATTERN.test(key))
    return failed(
      "usage",
      `--session-key must be 1 to 64 characters of letters, digits, '.', '_' or '-', starting with a letter or digit (got ${JSON.stringify(key)})`,
    );
  if (briefCount > 1)
    return failed(
      "usage",
      `--session-key accepts exactly one --brief (received ${briefCount}): a harness session cannot be continued by parallel briefs`,
    );
  return ok(key);
}

/** Where the record for `key` under `parentSession` lives. */
export function sessionRecordPath(
  stateDir: string,
  parentSession: string | null,
  key: string,
): string {
  const digest = createHash("sha256")
    .update(`${parentSession ?? ""}\n${key}`)
    .digest("hex");
  return join(stateDir, SESSIONS_DIR, `${digest}.json`);
}

/** The record fields that must be strings for a record to be read. */
const STRING_FIELDS = [
  "key",
  "harness",
  "account",
  "mode",
  "role",
  "target_dir",
  "config_dir",
  "created_at",
  "last_used_at",
] as const;

function readRecord(path: string): SessionRecord | null {
  const read = attempt(
    "unreadable",
    "session record",
    () => JSON.parse(readFileSync(path, "utf8")) as unknown,
  );
  if (!read.ok) return null;
  const v = read.value;
  if (!isMapping(v) || v.version !== 1) return null;
  if (typeof v.session_id !== "string" || !SESSION_ID.test(v.session_id))
    return null;
  return STRING_FIELDS.every((field) => typeof v[field] === "string")
    ? (v as unknown as SessionRecord)
    : null;
}

function writeRecord(path: string, record: SessionRecord): boolean {
  const dir = join(path, "..");
  const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const wrote = attempt("write", "session record", () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temp, path);
  });
  if (!wrote.ok) {
    swallow(
      wrote.failure.cause ?? new Error(wrote.failure.reason),
      "worker session record could not be written",
    );
    rmSync(temp, { force: true });
  }
  return wrote.ok;
}

/** The transcript files `<configDir>/projects/<dir>/<id>.jsonl`, never following a symlink. */
function transcriptsOf(configDir: string, sessionId: string): string[] {
  if (!SESSION_ID.test(sessionId)) return [];
  const root = join(configDir, "projects");
  const found: string[] = [];
  const listed = attempt("read", "projects directory", () => readdirSync(root));
  if (!listed.ok) return found;
  for (const name of listed.value) {
    const project = join(root, name);
    const file = join(project, `${sessionId}.jsonl`);
    const stat = attempt("read", "transcript", () => ({
      dir: lstatSync(project).isDirectory(),
      file: lstatSync(file).isFile(),
    }));
    if (stat.ok && stat.value.dir && stat.value.file) found.push(file);
  }
  return found;
}

function removeTranscripts(configDir: string, sessionId: string): void {
  for (const file of transcriptsOf(configDir, sessionId)) {
    try {
      rmSync(file, { force: true });
    } catch (error) {
      swallow(error, "worker session transcript could not be removed");
    }
  }
}

/** Take the per-key lock; a lock older than `ttlMs` is stale and replaced. */
function takeLock(path: string, ttlMs: number, nowMs: number): boolean {
  const tryCreate = (): boolean => {
    const made = attempt("lock", "session lock", () => {
      mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "wx", 0o600));
    });
    return made.ok;
  };
  if (tryCreate()) return true;
  const stat = attempt("lock", "session lock", () => statSync(path));
  if (!stat.ok || nowMs - stat.value.mtimeMs <= ttlMs) return false;
  rmSync(path, { force: true });
  return tryCreate();
}

/** The account fields a session record depends on. */
export type SessionAccount = Pick<
  MachineAccount,
  "name" | "vendor" | "configDir"
>;

/** What `planSession` decided for one brief. */
export interface SessionPlan {
  key: string;
  /** The `--session-id`/`--resume` argument, or null when this run is stateless. */
  argv: { id: string; resume: boolean } | null;
  /** Why the run is not (or not resumed): shown in the manifest. */
  note: string | null;
  /** Held lock; empty when the run is stateless. */
  lockPath: string | null;
  recordPath: string;
  /** The record this run resumes, or the one a fresh run will replace. */
  prior: SessionRecord | null;
  identity: Omit<
    SessionRecord,
    "session_id" | "created_at" | "last_used_at" | "version"
  >;
}

function unsupportedReason(
  account: SessionAccount,
  mode: WorkerMode,
): string | null {
  if (account.vendor !== claudeCode.name)
    return `session reuse unsupported for harness ${account.vendor}`;
  if (!REUSABLE_MODES.includes(mode))
    return `session reuse unsupported in --mode ${mode}`;
  return null;
}

function mismatchReason(
  prior: SessionRecord,
  now: SessionPlan["identity"],
  nowMs: number,
  ttlMs: number,
): string | null {
  const last = parseMs(prior.last_used_at);
  const differences: ReadonlyArray<readonly [boolean, string]> = [
    [!Number.isFinite(last) || nowMs - last > ttlMs, "prior session expired"],
    [
      prior.account !== now.account,
      `prior session used account ${prior.account}`,
    ],
    [
      prior.harness !== now.harness,
      `prior session used harness ${prior.harness}`,
    ],
    [prior.mode !== now.mode, `prior session used --mode ${prior.mode}`],
    [prior.role !== now.role, `prior session used role ${prior.role}`],
    [
      prior.target_dir !== now.target_dir,
      "prior session ran in another directory",
    ],
    [prior.model !== now.model, "prior session used another model"],
  ];
  const found = differences.find(([different]) => different);
  if (found !== undefined) return found[1];
  return transcriptsOf(prior.config_dir, prior.session_id).length === 0
    ? "transcript missing"
    : null;
}

/**
 * Decide whether this run resumes the key's session, starts a recorded fresh
 * one, or stays stateless, taking the per-key lock when it keeps a session.
 */
export function planSession(params: {
  stateDir: string;
  parentSession: string | null;
  key: string;
  account: SessionAccount;
  mode: WorkerMode;
  role: string;
  targetDir: string;
  model: string | null;
  ttlMs: number;
  nowMs?: number;
}): SessionPlan {
  const { account, key } = params;
  const nowMs = params.nowMs ?? currentMs();
  const recordPath = sessionRecordPath(
    params.stateDir,
    params.parentSession,
    key,
  );
  const identity = {
    key,
    parent_session: params.parentSession,
    harness: account.vendor,
    account: account.name,
    mode: params.mode,
    role: params.role,
    target_dir: params.targetDir,
    model: params.model,
    config_dir: account.configDir,
  };
  const stateless = (note: string): SessionPlan => ({
    key,
    argv: null,
    note,
    lockPath: null,
    recordPath,
    prior: null,
    identity,
  });
  const unsupported = unsupportedReason(account, params.mode);
  if (unsupported !== null) return stateless(unsupported);
  const lockPath = `${recordPath}.lock`;
  if (!takeLock(lockPath, params.ttlMs, nowMs))
    return stateless("session busy");
  const prior = readRecord(recordPath);
  const reason =
    prior === null
      ? "no prior session"
      : mismatchReason(prior, identity, nowMs, params.ttlMs);
  if (prior !== null && reason === null)
    return {
      key,
      argv: { id: prior.session_id, resume: true },
      note: null,
      lockPath,
      recordPath,
      prior,
      identity,
    };
  return {
    key,
    argv: { id: randomUUID(), resume: false },
    note: reason,
    lockPath,
    recordPath,
    prior,
    identity,
  };
}

/** The plan for one brief of a keyed run, or null when the run is not keyed. */
export function planBriefSession(params: {
  key: string | null | undefined;
  stateDir: string | undefined;
  parentSession: string | null;
  account: SessionAccount;
  mode: WorkerMode;
  role: string;
  targetDir: string;
  model: string | null;
  ttlMs: number;
}): SessionPlan | null {
  const { key, stateDir, ...rest } = params;
  if (key == null) return null;
  return planSession({ ...rest, key, stateDir: stateDir ?? workerStateRoot() });
}

/** Give back the per-key lock. */
export function releaseSession(plan: SessionPlan | null): void {
  if (plan?.lockPath != null) rmSync(plan.lockPath, { force: true });
}

/**
 * Settle the record after the run: refresh it when the brief answered, drop it
 * (and the transcript) when a resumed run failed, and tidy the transcript a
 * failed fresh run left. Returns what the manifest says.
 */
export function finishSession(
  plan: SessionPlan,
  status: WorkerStatus,
  nowMs: number = currentMs(),
): WorkerSessionResult {
  const base = {
    key: plan.key,
    reused: false,
    recorded: false,
    note: plan.note,
  };
  if (plan.argv === null) return base;
  const { id, resume } = plan.argv;
  const answered = status === "ok" || status === "blocked";
  if (answered) {
    const now = isoFromMs(nowMs);
    const recorded = writeRecord(plan.recordPath, {
      version: 1,
      ...plan.identity,
      session_id: id,
      created_at: resume && plan.prior !== null ? plan.prior.created_at : now,
      last_used_at: now,
    });
    if (!resume && plan.prior !== null && plan.prior.session_id !== id)
      removeTranscripts(plan.prior.config_dir, plan.prior.session_id);
    return {
      ...base,
      reused: resume,
      recorded,
      note: recorded ? plan.note : "session record could not be written",
    };
  }
  if (resume) {
    rmSync(plan.recordPath, { force: true });
  }
  removeTranscripts(plan.identity.config_dir, id);
  return {
    ...base,
    reused: resume,
    note: resume ? "resumed session failed; record dropped" : plan.note,
  };
}

/** Remove a lock whose last touch is more than `ttlMs` before `nowMs`. */
function reapStaleLock(path: string, ttlMs: number, nowMs: number): void {
  const stat = attempt("read", "session lock", () => statSync(path));
  if (stat.ok && nowMs - stat.value.mtimeMs > ttlMs)
    rmSync(path, { force: true });
}

/** When a record was last used; a record that does not read ages by its file time. */
function lastUsedMs(path: string, record: SessionRecord | null): number {
  if (record !== null) return parseMs(record.last_used_at);
  const stat = attempt("read", "session record", () => statSync(path));
  return stat.ok ? stat.value.mtimeMs : Number.NaN;
}

/** Remove an unlocked record (and its transcript) last used more than `ttlMs` ago; whether it went. */
function reapRecord(path: string, ttlMs: number, nowMs: number): boolean {
  if (existsSync(`${path}.lock`)) return false;
  const record = readRecord(path);
  const last = lastUsedMs(path, record);
  if (!Number.isFinite(last) || nowMs - last <= ttlMs) return false;
  if (record !== null) removeTranscripts(record.config_dir, record.session_id);
  rmSync(path, { force: true });
  return true;
}

/** Expire records and orphaned locks last used more than `ttlMs` before `nowMs`, removing their transcripts. */
export function reapExpiredSessions(
  stateDir: string,
  ttlMs: number,
  nowMs: number,
): string[] {
  const dir = join(stateDir, SESSIONS_DIR);
  if (!existsSync(dir)) return [];
  const listed = attempt("read", "sessions directory", () => readdirSync(dir));
  if (!listed.ok) return [];
  const reaped: string[] = [];
  for (const name of listed.value) {
    const path = join(dir, name);
    if (name.endsWith(".lock")) reapStaleLock(path, ttlMs, nowMs);
    else if (name.endsWith(".json") && reapRecord(path, ttlMs, nowMs))
      reaped.push(name);
  }
  return reaped;
}
